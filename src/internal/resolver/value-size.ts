import { ResolveError } from '../../errors.js'
import type { HoconValue } from '../../value.js'

/**
 * Objects and lists a resolved value may hold, counted once per place they
 * appear (as toObject() builds them; the resolver shares subtrees), the root
 * included (ts.hocon#250). The same limit, with the same message, as later
 * versions, counted on what each API returns (resolveWith after dropping the
 * source-only keys, allowUnresolved after stripping).
 */
export const MAX_VALUE_CONTAINERS = 5_000_000

/**
 * Fails when value, a resolved value as it is returned to the caller, holds
 * more than MAX_VALUE_CONTAINERS objects and lists.
 */
export function checkValueSize(value: HoconValue, originDescription?: string): void {
  if (containerCount(value, MAX_VALUE_CONTAINERS) > MAX_VALUE_CONTAINERS) {
    throw new ResolveError(
      (originDescription ? `${originDescription}: ` : '') +
        `resolved value too large: more than ${MAX_VALUE_CONTAINERS} objects and lists`,
      '',
      0,
      0,
    )
  }
}

/** A container being counted: its children and the count so far. */
type CountFrame = { v: HoconValue; kids: ReadonlyArray<HoconValue | undefined>; i: number; n: number }

/**
 * The objects and lists in root, once per place, or limit + 1 once that is
 * certain. Iterative, and each shared value is counted once and its count
 * reused at every place it appears, so the work is linear in the distinct
 * values, however often they are shared.
 */
function containerCount(root: HoconValue, limit: number): number {
  const isContainer = (v: HoconValue | undefined): v is HoconValue =>
    v !== undefined && (v.kind === 'array' || v.kind === 'object')
  if (!isContainer(root)) return 0
  const counted = new Map<HoconValue, number>()
  const frame = (v: HoconValue): CountFrame => ({
    v,
    kids: v.kind === 'array' ? v.items : Array.from((v as HoconValue & { kind: 'object' }).fields.values()),
    i: 0,
    n: 1,
  })
  const stack: CountFrame[] = [frame(root)]
  for (;;) {
    const f = stack[stack.length - 1]!
    if (f.n > limit) return limit + 1
    if (f.i < f.kids.length) {
      // A hole in a sparse array, a scalar, or a placeholder left by
      // allowUnresolved holds nothing.
      const kid = f.kids[f.i++]
      if (!isContainer(kid)) continue
      const known = counted.get(kid)
      if (known !== undefined) f.n += known
      else stack.push(frame(kid))
      continue
    }
    // Not over the limit: the check at the top of the loop ran last.
    const n = f.n
    counted.set(f.v, n)
    stack.pop()
    if (stack.length === 0) return n
    stack[stack.length - 1]!.n += n
  }
}
