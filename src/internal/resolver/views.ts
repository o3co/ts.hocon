/**
 * Look-back views (xx.hocon `docs/resolution-model.md` §4).
 *
 * A {@link View} maps slots to a **substitute**: the part of the slot's stack
 * below the entry being resolved (a stack), or {@link Empty} when there is
 * nothing below. A `${}` written in a stack entry is resolved in a view where
 * its own slot shows only what is below it; that is the whole of "look-back".
 *
 * A view maps a document slot by identity (through its `origin`, §3.4), and a
 * synthesized slot, a merged leaf, by its path and the entry instances it is
 * built from (§3.5). Only the document-slot mappings count for the cycle
 * markers ({@link View.slotKey}, §6.1), which keeps resolution finite (§10.1).
 * {@link Substitutes} hands out one substitute per `(stack, index)` (§4.2),
 * folded only when a lookup reads it (§10.2).
 */

import { Concat, Lst, Obj, type Path, type Slot, type Stack, Subst, type Val, newId, pathKey } from './values.js'

/**
 * The EMPTY substitute (§4.2): nothing below the entry `bottom`.
 *
 * `owned` is the set of {@link Subst} occurrences written inside that bottom
 * entry: they are the only ones the own-path exception of §4.4 applies to.
 */
export class Empty {
  readonly owned: ReadonlySet<Subst>

  constructor(bottom: Val) {
    this.owned = new Set(substsIn(bottom))
  }
}

export type Substitute = Stack | Empty

/**
 * `substitute(st, start)` (§4.2) as a reference: the entries `st[start:]` as
 * one substitute, folded only when a lookup first reads them (§10.2). Its
 * identity is the substitute's identity.
 */
export class Below {
  readonly id = newId()
  private _value: Substitute | undefined
  private _owned: ReadonlySet<Subst> | undefined

  constructor(
    private readonly st: Stack,
    private readonly start: number,
    private readonly fold: (entries: Stack) => Stack,
  ) {}

  /** Whether this substitute is EMPTY (nothing below), known without folding. */
  get empty(): boolean {
    return this.start >= this.st.length
  }

  /**
   * The {@link Subst} occurrences written inside the entry this substitute
   * stands under (`st[start - 1]`): the ones its look-back answers (E23
   * rule 1, §6.3). Computed once.
   */
  get owned(): ReadonlySet<Subst> {
    this._owned ??= new Set(substsIn(this.st[this.start - 1]!))
    return this._owned
  }

  /** EMPTY when there are no entries, the entry itself when there is one, else their fold (computed once). */
  value(): Substitute {
    let v = this._value
    if (v === undefined) {
      const rest = this.st.slice(this.start)
      if (rest.length === 0) v = new Empty(this.st[this.start - 1]!)
      else if (rest.length === 1) v = rest
      else v = this.fold(rest)
      this._value = v
    }
    return v
  }
}

/**
 * A view's identity for memo keys and markers: the sorted (mapping key,
 * substitute id) pairs, where a mapping key is a document slot's id or a
 * merged leaf's (path, entry ids).
 */
export type ViewKey = string

const NO_MAPPINGS: ViewKey = ''

type Mapping = {
  readonly sub: Below
  readonly path: Path
  /** A document slot (not a merged leaf). */
  readonly doc: boolean
  /** `mappingKey:substituteId`, one element of a view key. */
  readonly pair: string
}

// A view key joins its pairs with ';' and a pair is `mappingKey:substituteId`.
// It stays unambiguous because ids are digits only and `pathKey` is JSON, whose
// quoting delimits every path segment; keep both if either changes.
function mappingKey(slot: Slot): string {
  if (slot.synth) return `p${pathKey(slot.path)}#${slot.content()}`
  return `s${slot.origin.id}`
}

function keyOf(pairs: string[]): ViewKey {
  return pairs.sort().join(';')
}

/**
 * An immutable map to substitutes (§4.1). Two views are equal when they map
 * the same slots and paths to the same substitute instances, which is what
 * {@link key} captures; {@link slotKey} is the document-slot part.
 */
export class View {
  readonly key: ViewKey
  readonly slotKey: ViewKey

  constructor(private readonly m: ReadonlyMap<string, Mapping> = new Map()) {
    if (m.size > 0) {
      const all: string[] = []
      const docs: string[] = []
      for (const e of m.values()) {
        all.push(e.pair)
        if (e.doc) docs.push(e.pair)
      }
      this.key = keyOf(all)
      this.slotKey = keyOf(docs)
    } else {
      this.key = this.slotKey = NO_MAPPINGS
    }
  }

  /** The slot's substitute, or undefined when the view does not map it. */
  get(slot: Slot): Substitute | undefined {
    if (this.m.size === 0) return undefined
    return this.m.get(mappingKey(slot))?.sub.value()
  }

  /** The substitute the view maps the slot to (by identity), or undefined. */
  mappingOf(slot: Slot): Below | undefined {
    if (this.m.size === 0) return undefined
    return this.m.get(mappingKey(slot))?.sub
  }

  /** Every mapping's slot path, with its substitute. */
  *mappings(): Generator<{ readonly path: Path; readonly sub: Below }> {
    for (const e of this.m.values()) yield { path: e.path, sub: e.sub }
  }

  /** The paths of the slots the view maps to EMPTY (§4.3), with their substitutes. */
  *emptyMappings(): Generator<{ readonly path: Path; readonly sub: Below }> {
    for (const e of this.m.values()) if (e.sub.empty) yield { path: e.path, sub: e.sub }
  }

  /** The paths of the mapped slots strictly below `path` (§3.4). */
  pathsBelow(path: Path): Path[] {
    const out: Path[] = []
    if (this.m.size === 0) return out
    for (const e of this.m.values()) {
      if (e.path.length <= path.length) continue
      let under = true
      for (let i = 0; i < path.length; i++) if (e.path[i] !== path[i]) { under = false; break }
      if (under) out.push(e.path)
    }
    return out
  }

  with(slot: Slot, sub: Below): View {
    const m = new Map(this.m)
    const k = mappingKey(slot)
    m.set(k, { sub, path: slot.path, doc: !slot.synth, pair: `${k}:${sub.id}` })
    return new View(m)
  }

  /**
   * The mappings of slots at (or, with `strict`, strictly) below `path`: the
   * part of the view a memo entry depends on (§5.2, §5.3).
   */
  /** {@link below} for a slot's path, made only when the view has mappings. */
  belowSlot(slot: Slot): ViewKey {
    return this.m.size === 0 ? NO_MAPPINGS : this.below(slot.path)
  }

  below(path: Path, strict = false): ViewKey {
    if (this.m.size === 0) return NO_MAPPINGS
    const n = path.length
    const out: string[] = []
    for (const e of this.m.values()) {
      const p = e.path
      if (p.length < n || (strict && p.length === n)) continue
      let prefix = true
      for (let i = 0; i < n; i++) {
        if (p[i] !== path[i]) {
          prefix = false
          break
        }
      }
      if (prefix) out.push(e.pair)
    }
    return keyOf(out)
  }
}

export const ROOT_VIEW = new View()

/**
 * One {@link Below} per `(st, start)` (§4.2: the same `(st, i)` always gives
 * the same substitute instance).
 *
 * `fold` is merge.ts's `foldEntries`; it is passed in so that this module does
 * not depend on the merge rules.
 */
export class Substitutes {
  private readonly cache = new Map<Stack, Map<number, Below>>()

  constructor(private readonly fold: (entries: Stack) => Stack) {}

  get(st: Stack, start: number): Below {
    let held = this.cache.get(st)
    if (held === undefined) {
      held = new Map()
      this.cache.set(st, held)
    }
    let sub = held.get(start)
    if (sub === undefined) {
      sub = new Below(st, start, this.fold)
      held.set(start, sub)
    }
    return sub
  }
}

function substsIn(v: Val): Subst[] {
  const out: Subst[] = []
  const todo: Val[] = [v]
  while (todo.length > 0) {
    const x = todo.pop()!
    if (x instanceof Subst) out.push(x)
    // One push per element: a spread is one call argument per element, which
    // has an engine limit.
    else if (x instanceof Concat) for (const p of x.pieces) todo.push(p)
    else if (x instanceof Lst) for (const i of x.items) todo.push(i)
    else if (x instanceof Obj) for (const s of x.fields.values()) for (const e of s.stack) todo.push(e)
  }
  return out
}
