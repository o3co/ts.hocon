/**
 * What one resolve may build (xx.hocon `docs/resolution-model.md`): the limits
 * after a cycle break (§10.3, [o3co] J6, E24) and the size of a value (§10.4,
 * [o3co] J11, E25).
 *
 * A cycle break (an optional substitution frame catching a re-entry under
 * E23 rule 1, §6.3, other than a self re-entry) arms the limits. They stay armed
 * until the outermost active substitution frame finishes: that is the break's
 * region. While armed, a resolve may start at most {@link LOOKUP_LIMIT}
 * lookups and build at most {@link WEIGHT_PER_VALUE} × V weight units, V being
 * the number of values in the document. Past either limit it fails with
 * {@link ResolutionLimitError}, which no optional catches.
 *
 * The size of a value is limited with or without a cycle. Substitutions may
 * add at most {@link SIZE_ALLOWANCE} weight units to what the document itself
 * weighs. That is checked on the result, whose shared parts are written out
 * once per place, and, with V² / 8 more, on the sum of what concatenations and
 * merge stacks build on the way. Past either it fails with the same error. What
 * grows part by part is checked before each part is added.
 *
 * The resolver tells {@link Limits} where it is (a frame starts or ends, a
 * break is caught, a lookup starts, a join or a lookup finishes, a value is
 * kept, a stack or a merged field grows, the result is there); everything about
 * counting and weighing lives here.
 */

import { ResolutionLimitError } from '../../errors.js'
import { unwrapped } from './copied.js'
import { type FieldMeter, isWhitespaceString } from './merge.js'
import { pathToKey } from './utils.js'
import { Concat, Lst, Obj, type Path, Scalar, Subst, Unresolved, type Val } from './values.js'

/** L: lookups started while armed, per resolve. */
export const LOOKUP_LIMIT = 100_000
/** B = WEIGHT_PER_VALUE × V weight units built while armed, per resolve (no cap). */
export const WEIGHT_PER_VALUE = 10_000
/** W: weight units substitutions may add to the document's own size (§10.4). */
export const SIZE_ALLOWANCE = 5_000_000
/** What a field that several merged objects have weighs besides its entries (§10.4). */
const FIELD_WEIGHT = 8

const MESSAGE = 'resolution limit exceeded after a cycle break'
const SIZE_MESSAGE = 'resolved value too large'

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
 * D: the document counted as {@link documentValues} counts it, each value with
 * its own weight and each key with its text (§10.4).
 */
export function documentSize(root: Val): number {
  let n = 0
  const todo: Val[] = [root]
  while (todo.length > 0) {
    const v = todo.pop()!
    if (v instanceof Concat) {
      for (const p of v.pieces) todo.push(p)
      continue
    }
    n += ownWeight(v)
    if (v instanceof Lst) for (const i of v.items) todo.push(i)
    else if (v instanceof Obj) {
      for (const [k, s] of v.fields) {
        n += textWeight(k)
        for (const e of s.stack) todo.push(e)
      }
    }
  }
  return n
}

/** 1 per 16 UTF-8 bytes. */
function textWeight(text: string): number {
  return Math.floor(utf8Length(text) / 16)
}

/**
 * 1, plus 1 per 16 UTF-8 bytes of a scalar's text (its source text for a
 * number, a boolean or null). Objects and lists weigh 1; keys nothing.
 */
function ownWeight(v: Val): number {
  if (v instanceof Scalar) return 1 + textWeight(v.raw)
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

/** A scalar quicker to weigh at every place than to remember. */
function isShort(v: Val): boolean {
  return v instanceof Scalar && v.raw.length < 256
}

/** §5.5 only clears flags: a substituted object weighs what its base does, and so does a copy (§10.2 item 11). */
function unwrap(v: Val): Val {
  return v instanceof Obj ? unwrapped(v) : v instanceof Lst ? v.source : v
}

/**
 * What a join builds: a scalar's own weight, 1 plus the items of a list, 1 for
 * an object. Whitespace that §1.3 rule 3 drops (after a list or an object)
 * counts nothing.
 */
function joinWeight(pieces: readonly Val[]): number {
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

/**
 * The §10.3 and §10.4 state of one resolve. `written` is what the caller wrote,
 * when that is not `document`: for `resolveWith`, the receiver before its
 * substitutions are replaced, and the source.
 */
export class Limits implements FieldMeter {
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
  private builtWeight = 0 // §10.4: what concatenations and merge stacks built
  private _sizeLimits: { readonly result: number; readonly built: number } | undefined

  constructor(
    private readonly document: Obj,
    private readonly origin: string | undefined,
    private readonly written: readonly Obj[] = [document],
  ) {}

  get budget(): number {
    if (this._budget === undefined) {
      // V is a property of the document, which never changes while resolving,
      // so counting it at the first charge gives the value counted before
      // resolving.
      this._budget = WEIGHT_PER_VALUE * documentValues(this.document)
    }
    return this._budget
  }

  /**
   * What the result may weigh, D + W, and what may be built on the way,
   * D + W + V² / 8. Only asked for past W, so an ordinary document is never
   * measured.
   */
  private get sizeLimits(): { readonly result: number; readonly built: number } {
    if (this._sizeLimits === undefined) {
      const sum = (of: (root: Val) => number): number => this.written.reduce((n, o) => n + of(o), 0)
      const result = sum(documentSize) + SIZE_ALLOWANCE
      this._sizeLimits = { result, built: result + Math.floor(sum(documentValues) ** 2 / 8) }
    }
    return this._sizeLimits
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

  /**
   * An optional frame caught a re-entry. A self re-entry (the frame met its
   * own marker, no other frame between: `x = ${?x}`) arms nothing; a break
   * made further out arms, also at the re-entered frame.
   */
  cycleBreak(selfReentry: boolean): void {
    if (!selfReentry) this.armed = true
  }

  /** A concatenation is about to join `pieces` (at least one). */
  joined(pieces: Val[], c: Concat): void {
    if (!this.armed && pieces.length < 2) return
    const w = joinWeight(pieces)
    if (this.armed) this.charge(w, c)
    if (pieces.length > 1) this.build(w, c.fpath, c.line, c.col)
  }

  /**
   * The value `pieces` join to may be in a result. It weighs as much as they
   * do, without the 1 of each piece. Nothing is counted.
   */
  fitsResult(pieces: readonly Val[]): boolean {
    const w = joinWeight(pieces) - pieces.length
    return w <= SIZE_ALLOWANCE || w <= this.sizeLimits.result
  }

  /** A concatenation is about to be kept with `pieces` (§8.2). */
  kept(pieces: Val[], c: Concat): void {
    this.build(1 + joinWeight(pieces), c.fpath, c.line, c.col)
  }

  /** `c` is about to have `pieces`, as it takes in those of a kept concatenation. */
  keptGrows(pieces: number, c: Concat): void {
    this.fits(1 + pieces, c.fpath, c.line, c.col)
  }

  /** The walk of the field at `path` returns a stack of `entries`. */
  stack(entries: number, path: Path): void {
    this.build(1 + entries, path, 0, 0)
  }

  /** The stack of the walk of the field at `path` is about to have `entries`. */
  stackGrows(entries: number, path: Path): void {
    this.fits(1 + entries, path, 0, 0)
  }

  /**
   * The field that several merged objects have was put together, of `entries`.
   * It counts more than they do, as it is a field and mostly an object too.
   */
  mergedField(entries: number): void {
    this.build(FIELD_WEIGHT + entries, [], 0, 0)
  }

  /** Such a field is about to have `entries`. */
  room(entries: number): void {
    this.fits(FIELD_WEIGHT + entries, [], 0, 0)
  }

  /** The resolve is done, and `result` not written out yet. */
  finished(result: Obj): void {
    if (this.weigh(result, new Map(), SIZE_ALLOWANCE + 1, true) <= SIZE_ALLOWANCE) return
    const limit = this.sizeLimits.result
    if (this.weigh(result, new Map(), limit + 1, true) > limit) {
      throw this.limitError(`${SIZE_MESSAGE}: more than ${limit} weight units`, '', 0, 0)
    }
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

  private build(w: number, path: Path, line: number, col: number): void {
    this.fits(w, path, line, col)
    this.builtWeight += w
  }

  /** Throws unless `w` more may be built. `path` is empty where the field is not known. */
  private fits(w: number, path: Path, line: number, col: number): void {
    const built = this.builtWeight + w
    if (built <= SIZE_ALLOWANCE || built <= this.sizeLimits.built) return
    const key = pathToKey(path)
    const at = key === '' ? '' : ` (at ${key})`
    throw this.limitError(`${SIZE_MESSAGE}: more than ${this.sizeLimits.built} weight units built${at}`, key, line, col)
  }

  /** The written-out weight of §10.3, kept per instance for this resolve. */
  private writtenWeight(root: Val): number {
    return this.weigh(root, this.weights, this.budget + 1, false)
  }

  /**
   * The written-out weight of a resolved value: a part shared in several
   * places counts once per place. Computed without recursion, once per
   * instance (`done`), saturated at `cap`. With `keys`, the size of §10.4:
   * each key adds its text.
   *
   * `seen` is the weight of all that was met so far, each place counted. It
   * ends the walk at `cap`: weighing a lazy merge puts all its fields
   * together, and 3,000 fields that each add a key to an object of 50,000 would
   * make 150 million.
   */
  private weigh(root: Val, done: Map<Val, number>, cap: number, keys: boolean): number {
    const todo: Array<[Val, number]> = [[unwrap(root), -1]] // with its own weight and its short parts', once its other parts are weighed
    let seen = 0
    while (todo.length > 0) {
      const [v, own] = todo.pop()!
      const known = done.get(v)
      if (known !== undefined) {
        seen += known
        if (seen >= cap) return cap
        continue
      }
      const parts = this.parts(v)
      if (own < 0) {
        let w = ownWeight(v)
        if (keys && v instanceof Obj) for (const k of v.fields.keys()) w += textWeight(k)
        const at = todo.push([v, 0]) - 1
        for (const p of parts) {
          if (isShort(p)) w += ownWeight(p)
          else todo.push([unwrap(p), -1])
        }
        todo[at]![1] = w
        seen += w
        if (seen >= cap) return cap
        continue
      }
      let w = own
      for (const p of parts) if (!isShort(p)) w += done.get(unwrap(p))!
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
    if (v instanceof Unresolved) return v.stack ?? v.weighed ?? v.pieces ?? [] // a merge stack's entries, a concatenation's pieces
    return []
  }

  private error(detail: string, at: Subst | Concat): ResolutionLimitError {
    const key = at instanceof Subst ? pathToKey(at.path) : pathToKey(at.fpath)
    return this.limitError(`${MESSAGE}: ${detail}`, key, at.line, at.col)
  }

  private limitError(message: string, key: string, line: number, col: number): ResolutionLimitError {
    const origin = this.origin ? `${this.origin}: ` : '' // as the cycle error
    return new ResolutionLimitError(`${origin}${message}`, key, line, col)
  }
}
