/**
 * §10.3: limits after a cycle break (xx.hocon `docs/resolution-model.md`,
 * [o3co] J6, E24).
 *
 * A cycle break (an optional substitution frame catching a re-entry, other
 * than a substitution meeting only itself) arms the limits. They stay armed
 * until the outermost active substitution frame finishes: that is the break's
 * region. While armed, a resolve may start at most {@link LOOKUP_LIMIT}
 * lookups and build at most {@link WEIGHT_PER_VALUE} × V weight units, V being
 * the number of values in the documents resolved together (the receiver and
 * the source of a `resolveWith`, each counted as its own root). Past either
 * limit it fails with {@link ResolutionLimitError}, which no optional catches.
 *
 * The resolver tells {@link Limits} where it is (a frame starts or ends, a
 * break is caught, a lookup starts, a join or a lookup finishes); everything
 * about counting and weighing lives here.
 */

import { ResolutionLimitError } from '../../errors.js'
import { isWhitespaceString } from './merge.js'
import { Substituted } from './substituted.js'
import { pathToKey } from './utils.js'
import { Concat, Lst, Obj, Scalar, Subst, Unresolved, type Val } from './values.js'

/** L: lookups started while armed, per resolve. */
export const LOOKUP_LIMIT = 100_000
/** B = WEIGHT_PER_VALUE × V weight units built while armed, per resolve (no cap). */
export const WEIGHT_PER_VALUE = 10_000

const MESSAGE = 'resolution limit exceeded after a cycle break'

/**
 * V: the values of the document as §1.4 and §2 build it. A scalar, a
 * substitution, a list and an object count 1 each; a list adds its items, an
 * object every entry of every slot's stack (keys count nothing); a
 * concatenation counts only its pieces.
 */
export function documentValues(root: Val): number {
  let n = 0
  const todo: Val[] = [root]
  while (todo.length > 0) {
    const v = todo.pop()!
    if (v instanceof Concat) {
      for (const p of v.pieces) todo.push(p)
      continue
    }
    n++
    if (v instanceof Lst) for (const i of v.items) todo.push(i)
    else if (v instanceof Obj) for (const s of v.fields.values()) for (const e of s.stack) todo.push(e)
  }
  return n
}

/**
 * 1, plus 1 per 16 UTF-8 bytes of a scalar's text (its source text for a
 * number, a boolean or null). Objects and lists weigh 1; keys nothing.
 */
function ownWeight(v: Val): number {
  if (v instanceof Scalar) return 1 + Math.floor(utf8Length(v.raw) / 16)
  return 1
}

/**
 * UTF-8 bytes of `text`. A surrogate pair counts as the 4 bytes of the
 * character it encodes, and a lone surrogate as the 3 bytes of U+FFFD.
 */
export function utf8Length(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4
        i++
      } else {
        n += 3
      }
    } else n += 3
  }
  return n
}

/** §5.5 only clears flags: a substituted object weighs what its base does. */
function unwrap(v: Val): Val {
  while (v instanceof Substituted) v = v.base
  return v
}

/**
 * What a join builds: a scalar's own weight, 1 plus the items of a list, 1 for
 * an object. Whitespace that §1.3 rule 3 drops (after a list or an object)
 * counts nothing.
 */
function joinWeight(pieces: Val[]): number {
  let w = 0
  let prev: Val | undefined
  for (const v of pieces) {
    if ((prev instanceof Lst || prev instanceof Obj) && isWhitespaceString(v)) continue
    if (v instanceof Lst) w += 1 + v.items.length
    else w += ownWeight(v) // a scalar's own weight; 1 for an object
    prev = v
  }
  return w
}

/** The §10.3 state of one resolve. */
export class Limits {
  private _budget: number | undefined
  armed = false
  private depth = 0 // active substitution frames (§6.1 step 3)
  private lookups = 0
  private weight = 0

  /** The lookups counted while armed so far (diagnostics and probes). */
  get lookupCount(): number {
    return this.lookups
  }

  /** The weight counted while armed so far (diagnostics and probes). */
  get weightCount(): number {
    return this.weight
  }
  // Written-out weight per resolved value instance, saturated just above B
  // (each instance is weighed once).
  private readonly weights = new Map<Val, number>()
  // The pieces each unresolved concatenation keeps (see `kept`).
  private readonly keptPieces = new Map<Unresolved, Val[]>()

  constructor(
    private readonly documents: readonly Obj[],
    private readonly origin: string | undefined,
  ) {}

  get budget(): number {
    if (this._budget === undefined) {
      // V is a property of the document, which never changes while resolving,
      // so counting it at the first charge gives the value counted before
      // resolving.
      let v = 0
      for (const d of this.documents) v += documentValues(d)
      this._budget = WEIGHT_PER_VALUE * v
    }
    return this._budget
  }

  // ---- where the resolver is

  /** A substitution reached §6.1 step 3 (not a memo hit, not active). */
  frameStarted(s: Subst): void {
    if (this.armed) {
      this.lookups++
      if (this.lookups > LOOKUP_LIMIT) {
        throw this.error(`more than ${LOOKUP_LIMIT} lookups (at \${${pathToKey(s.path)}})`, s)
      }
    }
    this.depth++
  }

  /** The frame returned or raised. The outermost one closes the region. */
  frameFinished(): void {
    this.depth--
    if (this.depth === 0) this.armed = false
  }

  /** An optional frame caught a re-entry. A substitution meeting only itself (`x = ${?x}`) arms nothing. */
  cycleBreak(selfReentry: boolean): void {
    if (!selfReentry) this.armed = true
  }

  /** A concatenation is about to join `pieces` (at least one). */
  joined(pieces: Val[], c: Concat): void {
    if (this.armed) this.charge(joinWeight(pieces), c)
  }

  /**
   * allowUnresolved: a concatenation was kept unjoined as `u` because one of
   * its resolved `pieces` is unresolved. It is not charged as a join; `u`
   * weighs 1 plus the written-out weight of each of these pieces when a lookup
   * returns it.
   */
  kept(u: Unresolved, pieces: Val[]): void {
    this.keptPieces.set(u, pieces)
  }

  /** An unrestricted lookup finished with `v`. */
  lookedUp(v: Val, s: Subst): void {
    if (this.armed) this.charge(this.writtenWeight(v), s)
  }

  // ---- counting

  private charge(w: number, at: Subst | Concat): void {
    this.weight += w
    if (this.weight > this.budget) {
      const where = at instanceof Subst ? `\${${pathToKey(at.path)}}` : `concatenation in ${pathToKey(at.fpath)}`
      throw this.error(`more than ${this.budget} weight units built (at ${where})`, at)
    }
  }

  /**
   * The written-out weight of a resolved value: a part shared in several
   * places counts once per place. Computed without recursion, once per
   * instance, saturated at B + 1.
   */
  private writtenWeight(root: Val): number {
    const cap = this.budget + 1
    const done = this.weights
    const todo: Array<[Val, boolean]> = [[unwrap(root), false]]
    while (todo.length > 0) {
      const [v, childrenDone] = todo.pop()!
      if (done.has(v)) continue
      const parts = this.parts(v)
      if (!childrenDone) {
        todo.push([v, true])
        for (const p of parts) {
          const u = unwrap(p)
          if (!done.has(u)) todo.push([u, false])
        }
        continue
      }
      let w = ownWeight(v)
      for (const p of parts) {
        w += done.get(unwrap(p))!
        if (w >= cap) {
          w = cap
          break
        }
      }
      done.set(v, w)
    }
    return done.get(unwrap(root))!
  }

  /**
   * What a value's written-out weight adds to its own: a list's items, every
   * entry of an object's slots, what an unresolved value keeps
   * (allowUnresolved: a concatenation its resolved pieces, a merge stack its
   * entries, an unresolved substitution nothing).
   */
  private parts(v: Val): Val[] {
    if (v instanceof Lst) return v.items
    if (v instanceof Obj) {
      const out: Val[] = []
      for (const s of v.fields.values()) for (const x of s.stack) out.push(x)
      return out
    }
    if (v instanceof Unresolved) {
      const kept = this.keptPieces.get(v)
      if (kept !== undefined) return kept
      if (v.stack !== undefined) return v.stack // a merge stack: every entry it kept
      return v.pieces ?? []
    }
    return []
  }

  private error(detail: string, at: Subst | Concat): ResolutionLimitError {
    const key = at instanceof Subst ? pathToKey(at.path) : pathToKey(at.fpath)
    const origin = this.origin ? `${this.origin}: ` : '' // as the cycle error
    return new ResolutionLimitError(`${origin}${MESSAGE}: ${detail}`, key, at.line, at.col)
  }
}
