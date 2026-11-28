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
import { Lst, Obj, type Path, Scalar, Slot, type Val, isResolved } from './values.js'

type HoconObject = HoconValue & { kind: 'object' }

// Public values made from an unquoted string, and objects that ignore
// fallbacks (see the module comment). Every code path that copies a public
// object with fields dropped goes through {@link sameMarks}.
const UNQUOTED = new WeakSet<object>()
const IGNORES_FALLBACKS = new WeakSet<object>()

/**
 * An unresolved value inside a public value tree. `value` is the model value
 * (or stack) it stands for, for debugging only.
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
