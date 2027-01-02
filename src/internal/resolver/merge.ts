/**
 * The two ways values combine (xx.hocon `docs/resolution-model.md`).
 *
 * - {@link fallback} (§2.1) puts one stack on top of another. Repeated
 *   assignment, dotted paths, includes, the stack walk (§3.2 W5), object
 *   concatenation and `withFallback` (§8.3) all use it. While resolving, an
 *   object merge is the lazy {@link Overlay} of §10.2; at parse time (and in
 *   `withFallback`) it is a plain merged {@link Obj}.
 * - {@link join} / {@link consolidate} (§1.3) join the pieces of a value
 *   concatenation, at parse time (§1.4) and when a concatenation resolves.
 *
 * They never mutate their inputs (except {@link mergeIncluded}, which adds to
 * the object being built, and the private lists of {@link foldInto}), and they
 * keep slot identity wherever the spec says a slot is kept.
 */

import { ResolveError } from '../../errors.js'
import { Flagged } from './flagged.js'
import { type Task, run } from './task.js'
import {
  Concat,
  Folded,
  Lst,
  Obj,
  type Path,
  Scalar,
  Slot,
  type Stack,
  Subst,
  Unresolved,
  UnresolvedKeys,
  type Val,
  carriesStack,
  enterLazy,
  fieldResolved,
  finished,
  inertTask,
  isResolved,
  lazyRead,
  leaveLazy,
  stackIgnoresFallbacks,
} from './values.js'

/**
 * What a resolve counts of the objects it merges (§10.4). Both throw when the
 * field takes the resolve past its limit. At parse time nothing is counted.
 */
export interface FieldMeter {
  /** A field that several merged objects have is about to have `entries`. */
  room(entries: number): void
  /** Such a field was put together, of `entries`. */
  mergedField(entries: number): void
}

function isPending(v: Val): boolean {
  return v instanceof Subst || v instanceof Concat || v instanceof Unresolved
}

/**
 * §2.1 `fallback(top, existing)`: the first rule that matches.
 *
 * `meter` is the resolve's, undefined at parse time and in `withFallback`.
 * While resolving, an object merge is an {@link Overlay} (§10.2) whose merged
 * keys are synthesized slots (§3.5). `receiverFirst` is the key order of `withFallback` (§8.3): the top's keys first at every level
 * merged by the call. Otherwise the order is the parse-time document order
 * (the existing keys first).
 */
export function fallback(
  top: Stack,
  existing: Stack,
  meter: FieldMeter | undefined,
  receiverFirst = false,
): Stack {
  // F1 (no existing stack) is the caller's: every caller has one.
  if (stackIgnoresFallbacks(top)) return top // F2: everything below is dropped, never evaluated
  if (top.length > 1) return [...top, ...existing] // F3
  const t = top[0]!
  if (existing.length > 1 || isPending(existing[0]!)) return [t, ...existing] // F4
  const e = existing[0]!
  if (t instanceof Obj && e instanceof Obj) {
    // F5
    if (meter !== undefined) return [new Overlay([t, e], meter)]
    return [mergeObj(t, e, receiverFirst)]
  }
  if (t instanceof Obj) {
    // F6 (t is not flagged here: F2 caught that)
    if (isResolved(t)) return [flagged(t)]
    return [t, ...existing]
  }
  return [t, ...existing] // F7
}

/**
 * `slot.stack := fallback(top, slot.stack)` at parse time (§2.2), copying
 * nothing (§10.2 item 8): the builder owns every object and stack it builds.
 * When the rule puts `top` above the stack (F3, F4, F6 with an unresolved
 * object, F7) the entries go on top in place, and F5 merges the new object
 * into the existing one ({@link mergeInto}). So N writes to one key, or N keys
 * added to one object (a dotted path, a nested key reached through F5, an
 * include), build in O(N). The rules are {@link fallback}'s; they read only
 * the existing top entry and the number of entries.
 */
export function fallbackInto(slot: Slot, top: Stack): void {
  mergeAll([[slot, top]])
}

/** Slots, each with the entries still to be put on top of it. */
type Merges = Array<readonly [Slot, Stack]>

/**
 * {@link fallbackInto} for each of `todo`. Iterative: the nested merges are
 * added to `todo`, so two objects that overlap many levels deep do not nest
 * the engine's stack.
 */
function mergeAll(todo: Merges): void {
  while (todo.length > 0) {
    const [s, t] = todo.pop()!
    const merge = putInto(s, t)
    if (merge !== undefined) mergeInto(merge.e, merge.t, todo)
  }
}

/** One step of {@link fallbackInto}: the F5 merge `slot` still needs, if any. */
function putInto(slot: Slot, top: Stack): { readonly e: Obj; readonly t: Obj } | undefined {
  if (stackIgnoresFallbacks(top)) {
    slot.stack = top // F2
    return undefined
  }
  if (top.length > 1 || slot.depth > 1 || isPending(slot.top)) {
    slot.pushTops(top) // F3 / F4
    return undefined
  }
  const t = top[0]!
  const e = slot.top
  if (t instanceof Obj && e instanceof Obj) {
    // F5. A frozen object is not the builder's (an included document's, or
    // the source's of a resolveWith), and may answer "resolved" from a cache,
    // so it is copied before anything is written into it.
    if (!e.frozen) return { e, t }
    const copy = new Obj(new Map([...e.fields].map(([k, s]) => [k, ownSlot(s)])), e.flag, false)
    slot.stack = [copy]
    return { e: copy, t }
  }
  if (t instanceof Obj && isResolved(t)) {
    slot.stack = [flagged(t)] // F6
    return undefined
  }
  slot.pushTops(top) // F6 (unresolved object) / F7
  return undefined
}

/**
 * F5 at parse time, in place: `t` merged into `e`, the result `merge(t, e)`
 * gives. A key in both gets `fallback(t.k, e.k)` on e's slot, which is added
 * to `todo`; a key only in `t` is appended with t's slot, so existing keys
 * keep their position. The flag is e's. The builder owns `e`, and drops `t`
 * afterwards unless `t` is frozen, whose slots are copied.
 */
function mergeInto(e: Obj, t: Obj, todo: Merges): void {
  const fields = e.fields
  for (const [k, ts] of t.fields) {
    const es = fields.get(k)
    if (es === undefined) fields.set(k, t.frozen ? ownSlot(ts) : ts)
    else todo.push([es, ts.stack])
  }
}

/** A copy of a frozen object's slot, for the builder to write into. */
function ownSlot(s: Slot): Slot {
  return new Slot(s.key, s.stack, s.pathSource, s.synth)
}

/** `t` with the flag set (F6), sharing nothing a later write could change. */
function flagged(t: Obj): Obj {
  if (t instanceof Overlay) {
    const copy = new Overlay([...t.layers], t.meter, true)
    copy.chain = t.chain // the same fields: a concatenation's are folded join by join
    return copy
  }
  if (t.lazy) return new Flagged(t)
  const copy = new Obj(t.frozen ? t.fields : new Map(t.fields), true, t.frozen)
  copy.final = t.final
  return copy
}

/**
 * `fallback(st, nxt)` as a list of the caller's own (§10.2): F3 / F4 extend
 * `st` in place when it is one already (`owned`), once `meter` has room for the
 * result. The caller ({@link Overlay.getField}) stops before `st` ignores
 * fallbacks, so F2 never applies here.
 */
export function foldInto(st: Stack, nxt: Stack, owned: boolean, meter: FieldMeter): Stack {
  if (st.length > 1 || nxt.length > 1 || isPending(nxt[0]!) || isPending(st[0]!)) {
    meter.room(st.length + nxt.length)
    const out = owned ? st : [...st]
    for (const x of nxt) out.push(x)
    return out
  }
  return fallback(st, nxt, meter) // a new list: F5 to F7
}

/**
 * The left fold `m := [e0]; m := fallback(m, [e])` over `entries` (§4.2
 * substitute), extending `m` in place (§10.2).
 */
export function foldEntries(entries: Stack, meter: FieldMeter): Stack {
  let m: Stack = [entries[0]!]
  for (let i = 1; i < entries.length; i++) {
    const v = entries[i]!
    if (stackIgnoresFallbacks(m)) break // F2: nothing below is kept
    if (m.length > 1 || isPending(m[0]!)) m.push(v) // F3 / F4
    else m = fallback(m, [v], meter) // a new list: F5 to F7
  }
  return m
}

/**
 * `merge(t, e)` at parse time or in `withFallback`: a key in both gets a new
 * slot holding `fallback(t.k, e.k)`; a key in one keeps that same slot, and so
 * does a key whose top stack ignores fallbacks (F2 returns it unchanged). The
 * flag is `e`'s. The result is not frozen yet: the builder (or `withFallback`)
 * freezes the finished tree.
 */
function mergeObj(t0: Obj, e0: Obj, receiverFirst: boolean): Obj {
  // Iterative: a nested F5 merge is a new object filled from the worklist, so
  // merging two deep trees (withFallback of a resolved Config) does not nest
  // the engine's stack. The result is the recursive definition's.
  const root = new Obj(new Map(), e0.flag, false)
  const todo: Array<readonly [Obj, Obj, Obj]> = [[t0, e0, root]]
  while (todo.length > 0) {
    const [t, e, into] = todo.pop()!
    const out = into.fields
    const [first, second] = receiverFirst ? [t, e] : [e, t]
    for (const [k, s] of first.fields) {
      const other = second.fields.get(k)
      if (other === undefined) {
        out.set(k, s)
        continue
      }
      const [ts, es] = receiverFirst ? [s, other] : [other, s]
      const tt = ts.stack
      const et = es.stack
      if (
        !stackIgnoresFallbacks(tt) &&
        tt.length === 1 &&
        et.length === 1 &&
        !isPending(et[0]!) &&
        tt[0] instanceof Obj &&
        et[0] instanceof Obj
      ) {
        // F5, as fallback() would merge it
        const child = new Obj(new Map(), et[0].flag, false)
        out.set(k, new Slot(k, [child], es.pathSource))
        todo.push([tt[0], et[0], child])
        continue
      }
      const stack = fallback(tt, et, undefined, receiverFirst)
      out.set(k, stack === tt ? ts : new Slot(k, stack, es.pathSource))
    }
    for (const [k, s] of second.fields) if (!out.has(k)) out.set(k, s)
  }
  return root
}

/** An overlay of at most this many layers asks each of them for a key (§10.2 item 1). */
const MAX_SCANNED_LAYERS = 8

/** An index holds at most this many entries per layer and per key of the distinct objects in them. */
const MAX_INDEX_REPEAT = 4

/**
 * What {@link indexByKey} costs, in layers and keys gone through. Infinity if
 * there is to be no index: a layer is an overlay or a patch, whose keys would
 * have to be merged first, or wide objects are joined again and again, which
 * would make the index far larger than they are.
 */
function indexCost(layers: readonly Obj[]): number {
  const holders = layers.map((l) => l.inner)
  if (holders.some((h) => h.constructor !== Obj)) return Infinity
  const keys = (objs: Iterable<Obj>): number => {
    let n = 0
    for (const o of objs) n += o.fields.size
    return n
  }
  const all = keys(holders)
  return all > MAX_INDEX_REPEAT * (layers.length + keys(new Set(holders))) ? Infinity : layers.length + all
}

/** The layers that hold each key, in the order of `layers`. */
function indexByKey(layers: readonly Obj[]): Map<string, Obj[]> {
  const index = new Map<string, Obj[]>()
  for (const layer of layers) {
    for (const k of layer.inner.fields.keys()) {
      const holders = index.get(k)
      if (holders === undefined) index.set(k, [layer])
      else holders.push(layer)
    }
  }
  return index
}

/**
 * §10.2 lazy merge of objects built while resolving: `layers`, top first,
 * merged with the §2.1 rules only on demand.
 *
 * {@link getField} folds one key's stacks top-down and stops at the first
 * stack that ignores fallbacks (F2). A key that one layer alone supplies keeps
 * that layer's slot; any other key is a synthesized slot (§3.5). The key set
 * and {@link fields} are built only when the object is iterated. The flag is
 * the bottom layer's (F5), unless set (F6).
 *
 * A {@link chain} overlay holds the objects one concatenation joined
 * ({@link consolidate}); its fields are folded join by join instead.
 */
export class Overlay extends Obj {
  private cache = new Map<string, Slot | undefined>()

  /**
   * True for the overlay one concatenation's object joins build (§1.3 rule 1,
   * {@link consolidate}): each join folds the new object over the result so
   * far, as an overlay per join would (§10.2 item 1). A walk's overlay (§3.2
   * W5) folds its layers as one.
   */
  chain = false

  constructor(
    readonly layers: Obj[],
    readonly meter: FieldMeter,
    private readonly setFlag?: boolean,
  ) {
    super(undefined)
    this._fields = undefined // built on first iteration
    this.final = layers.every(finished)
  }

  override get flag(): boolean {
    if (this.setFlag !== undefined) return this.setFlag
    const bottom = this.layers[this.layers.length - 1]!
    if (bottom.constructor === Obj) return bottom.flag
    enterLazy()
    try {
      return bottom.flag
    } finally {
      leaveLazy()
    }
  }

  /** The layers that hold each key, once asking them all has cost as much as listing their keys. */
  private index: Map<string, Obj[]> | undefined
  /** How often a layer was asked for a key it does not hold, since the layers last changed. */
  private missed = 0
  /** Below this many misses there is no index. */
  private indexFrom = 0

  /**
   * The layers to ask for `k`, top first: a layer left out does not hold it.
   * An index is made only when the misses have paid for it, so an overlay read
   * once or twice, or answered by its top layers, never lists its keys.
   */
  private layersFor(k: string): readonly Obj[] {
    if (this.index === undefined) {
      const n = this.layers.length
      if (n <= MAX_SCANNED_LAYERS || this.missed < Math.max(n, this.indexFrom)) return this.layers
      this.indexFrom = indexCost(this.layers)
      if (this.missed < this.indexFrom) return this.layers
      this.index = indexByKey(this.layers)
    }
    return this.index.get(k) ?? []
  }

  private reset(): void {
    this.index = undefined
    this.missed = 0
    this.indexFrom = 0
    this.cache = new Map()
    this._fields = undefined
    this._res = undefined
    this._car = undefined
    this._carrying = undefined
    this._keys = undefined
    this._prefix = undefined
    this._unresolved = undefined
    this._inert = undefined
  }

  /** Add a bottom layer. Only while the walk that made this overlay still owns it (§3.2 W5: one overlay per walk). */
  append(layer: Obj): void {
    this.layers.push(layer)
    this.added(layer)
  }

  /** Add a top layer. Only while the concatenation that made this overlay still owns it ({@link consolidate}). */
  pushTop(layer: Obj): void {
    this.layers.unshift(layer)
    this.added(layer)
  }

  private added(layer: Obj): void {
    this.final &&= layer.final
    this.reset()
  }

  override get lazy(): boolean {
    return true
  }

  override getField(k: string): Slot | undefined {
    if (this._fields !== undefined) return this._fields.get(k)
    if (this.cache.has(k)) return this.cache.get(k)
    return run(this.fieldTask(k))
  }

  override *fieldTask(k: string): Task<Slot | undefined> {
    if (this._fields !== undefined) return this._fields.get(k)
    if (this.cache.has(k)) return this.cache.get(k)
    if (this.chain) {
      const r = (yield* this.chainField(k)) as Slot | undefined
      this.cache.set(k, r)
      return r
    }
    let first: Slot | undefined
    let st: Stack = []
    let owned = false
    let folded: Folded | undefined // §10.2 item 9, from the second layer that has the key
    for (const layer of this.layersFor(k)) {
      const f: Slot | undefined = layer.lazy ? yield layer.fieldTask(k) : layer.getField(k)
      if (f === undefined) {
        this.missed++
        continue
      }
      if (first === undefined) {
        first = f
        st = f.stack
        if (stackIgnoresFallbacks(st)) break
        continue
      }
      if (folded === undefined) {
        folded = new Folded()
        folded.add(first.stack)
      }
      if ((yield* folded.allFolded(f.stack)) as boolean) {
        continue // §10.2 item 9: an inert value folded under itself adds nothing
      }
      st = foldInto(st, f.stack, owned, this.meter)
      owned = true
      folded.add(f.stack)
      if (stackIgnoresFallbacks(st)) break
    }
    if (owned) this.meter.mergedField(st.length)
    const r = first === undefined ? undefined : !owned ? first : new Slot(k, st, first.pathSource, true)
    this.cache.set(k, r)
    return r
  }

  /**
   * A {@link chain} overlay's fold of `k` (§1.3, §10.2 item 1). The layers are
   * the joined objects, top first, and the join of q_j onto the result so far
   * R_(j-1) is the two-layer fold [q_j, R_(j-1)]: the slots are collected down
   * to the first whose stack ignores fallbacks (F2: no layer below it is
   * asked), then folded bottom up, item 9's skip judged against the joining
   * object's own entries only. Judged against everything folded from the
   * layers above (one flat fold), the same object joined twice loses its later
   * join and keys come out in another order.
   *
   * The result is the reference model's `chain_field`. Its entries are kept
   * bottom first in a private list that each join extends in place (F3/F4),
   * with the set of its distinct entries beside it, so a join costs its own
   * slot's entries, not the result's.
   */
  private *chainField(k: string): Task<Slot | undefined> {
    const found: Slot[] = []
    for (const layer of this.layersFor(k)) {
      const f: Slot | undefined = layer.lazy ? yield layer.fieldTask(k) : layer.getField(k)
      if (f === undefined) {
        this.missed++
        continue
      }
      found.push(f)
      if (stackIgnoresFallbacks(f.stack)) break
    }
    if (found.length <= 1) return found[0]
    // R, the result so far: a joined object's own slot (`slot`), or the
    // entries a fold made, bottom first (`rev`). `held` is R's distinct entries.
    let slot: Slot | undefined = found[found.length - 1]!
    let rev: Val[] = []
    let held = new Set<Val>(slot.stack)
    let path = slot.pathSource
    for (let i = found.length - 2; i >= 0; i--) {
      const f = found[i]!
      const fs = f.stack
      // §10.2 item 9: R holds only inert entries of q_j's own (by identity),
      // and q_j keeps nothing unresolved, so folding R under q_j adds nothing.
      if (held.size <= fs.length && !fs.some((x) => x instanceof Unresolved)) {
        const mine = new Set<Val>(fs)
        let adds = false
        for (const x of held) {
          if (!mine.has(x) || !((yield* inertTask(x)) as boolean)) {
            adds = true
            break
          }
        }
        if (!adds) {
          slot = f
          held = mine
          continue
        }
      }
      // foldInto([...fs], R): F3/F4 put q_j's entries on top of R's; otherwise
      // both are one entry and fallback() combines them (F5-F7).
      const n = slot !== undefined ? slot.stack.length : rev.length
      const top = slot !== undefined ? slot.stack[0]! : rev[rev.length - 1]!
      if (fs.length > 1 || n > 1 || isPending(top) || isPending(fs[0]!)) {
        this.meter.room(fs.length + n)
        if (slot !== undefined) rev = [...slot.stack].reverse()
        for (let j = fs.length - 1; j >= 0; j--) {
          rev.push(fs[j]!)
          held.add(fs[j]!)
        }
      } else {
        rev = fallback(fs, [top], this.meter).reverse() // a new list: F5 to F7
        held = new Set(rev)
      }
      slot = undefined
      path = f.pathSource
    }
    if (slot !== undefined) return slot
    this.meter.mergedField(rev.length)
    return new Slot(k, rev.reverse(), path, true)
  }

  // §10.2 item 6: the key list, computed once; or, for a nested overlay that
  // an outer walk entered first, its keys as a prefix of the outer list.
  private _keys: readonly string[] | undefined
  private _prefix: { readonly list: readonly string[]; readonly length: number } | undefined

  /**
   * Bottom layer first, so existing keys keep their position (F5). One walk
   * through the layers, iterative so a long chain of overlays does not nest
   * the call stack (§10.2 item 6):
   * - a §5.5 substituted layer and a copy (item 11) have their base's keys in
   *   its order, so the walk goes on into the base (no field map is built);
   * - a patch gives its base's keys, minus a removed key;
   * - a layer met twice is walked once;
   * - a nested overlay whose keys are known is not walked again, and one the
   *   walk entered first, before any key was listed, records its keys as a
   *   prefix of this list instead of a copy.
   * Without this a chain of overrides (`b_i = ${b_(i-1)} {x = i}`) re-walks
   * every level below it: O(N²) for a linear-size output.
   */
  override fieldKeys(): readonly string[] {
    if (this._keys !== undefined) return this._keys
    if (this._prefix !== undefined) {
      this._keys = this._prefix.list.slice(0, this._prefix.length)
      return this._keys
    }
    const out: string[] = []
    const seen = new Set<string>()
    const done = new Set<Obj>()
    const add = (ks: Iterable<string>): void => {
      for (const k of ks) {
        if (!seen.has(k)) {
          seen.add(k)
          out.push(k)
        }
      }
    }
    // A pending entry is a layer to walk, or a nested overlay whose layers
    // have all been walked (its keys are then a prefix of `out`).
    const todo: Array<Obj | { readonly entered: Overlay }> = [this]
    while (todo.length > 0) {
      const x = todo.pop()!
      if (!(x instanceof Obj)) {
        x.entered._prefix = { list: out, length: out.length }
        continue
      }
      const o = x.inner
      if (done.has(o)) continue
      done.add(o)
      if (!(o instanceof Overlay)) {
        add(o.constructor === Obj ? o.fields.keys() : lazyRead(() => o.fieldKeys()))
      } else if (o !== this && (o._keys !== undefined || o._prefix !== undefined)) {
        add(o.fieldKeys())
      } else {
        if (o !== this && out.length === 0) todo.push({ entered: o })
        // Visit layers bottom first: push top first so the bottom pops first.
        for (const layer of o.layers) todo.push(layer)
      }
    }
    this._keys = out
    return out
  }

  override nkeys(): number {
    return this.fieldKeys().length
  }

  override get fields(): Map<string, Slot> {
    if (this._fields === undefined) {
      const fields = new Map<string, Slot>()
      for (const k of this.fieldKeys()) fields.set(k, this.getField(k)!)
      this._fields = fields
    }
    return this._fields
  }

  /**
   * §10.2 item 5: a key resolved in every layer that has it is resolved in
   * the merge (F2 / F5 / F6 keep it so), so only the keys some layer has
   * unresolved are merged and looked at. A resolved layer has nothing to give,
   * and a layer met twice (an object merged with itself) is looked at once, so
   * a nested overlay is never walked twice.
   */
  private _unresolved: UnresolvedKeys | undefined

  override unresolvedKeys(): Generator<string> {
    return (this._unresolved ??= new UnresolvedKeys(this.findUnresolved())).keys()
  }

  private *findUnresolved(): Generator<string> {
    const seen = new Set<string>()
    const met = new Set<Obj>()
    for (const layer of this.layers) {
      if (met.has(layer) || layer.isResolved()) continue
      met.add(layer)
      for (const k of layer.unresolvedKeys()) {
        if (seen.has(k)) continue
        seen.add(k)
        const s = this.getField(k)
        if (s !== undefined && !fieldResolved(s)) yield k
      }
    }
  }

  override isResolved(): boolean {
    if (this._res === undefined) this._res = run(this.resolvedTask())
    return this._res
  }

  override *resolvedTask(): Task<boolean> {
    if (this._res === undefined) {
      let all = true
      for (const l of this.layers) {
        const r: boolean = yield l.resolvedTask()
        if (!r) {
          all = false
          break
        }
      }
      this._res = all || this.unresolvedKeys().next().done === true
    }
    return this._res
  }

  override carries(): boolean {
    if (this._car === undefined) this._car = this.flag || this.carryingKeys().length > 0
    return this._car
  }

  /**
   * §10.2 item 7: the carrying keys without a field map. A key that only the
   * widest layer holds keeps that layer's slot, so it carries exactly when it
   * carries there; every other key is merged and looked at, since the fold
   * itself can flag a child (F6). The widest layer is chosen by key count (a
   * patch or a §5.5 wrapper counts its base's keys without listing them).
   * Computed once.
   */
  override carryingKeys(): readonly string[] {
    if (this._carrying === undefined) {
      let widest = this.layers[0]!
      let most = lazyRead(() => widest.nkeys())
      for (let i = 1; i < this.layers.length; i++) {
        const n = lazyRead(() => this.layers[i]!.nkeys())
        if (n > most) {
          widest = this.layers[i]!
          most = n
        }
      }
      const seen = new Set<string>()
      const out: string[] = []
      for (const layer of this.layers) {
        for (const k of lazyRead(() => (layer === widest ? layer.carryingKeys() : layer.fieldKeys()))) {
          if (seen.has(k)) continue
          seen.add(k)
          if (carriesStack(this.getField(k)!.stack)) out.push(k)
        }
      }
      this._carrying = out
    }
    return this._carrying
  }
}

/**
 * §2.2 include: each key of the included root, in its order, goes on top of
 * the including object's stack for that key; new keys are appended.
 */
export function mergeIncluded(obj: Obj, included: Obj, path: Path): void {
  for (const [k, s] of included.fields) {
    const existing = obj.fields.get(k)
    if (existing !== undefined) fallbackInto(existing, s.stack)
    else obj.fields.set(k, new Slot(k, s.stack, [...path, k]))
  }
}

// ---------------------------------------------------------------- §1.3 join

const CANONICAL_INT = /^(?:0|[1-9][0-9]*)$/
const I32_MAX = 2_147_483_647

/**
 * Lightbend's `ConfigImplUtil.isWhitespace`: a Java whitespace character, or
 * U+00A0, U+2007, U+202F, U+FEFF (§1.3 rule 3). Java's `isWhitespace` is the
 * Unicode separators Zs / Zl / Zp (minus the three no-break spaces, which
 * Lightbend adds back) plus the ASCII controls below.
 */
const WHITESPACE = /^[\t\n\v\f\r\x1c-\x1f\p{Zs}\p{Zl}\p{Zp}﻿]*$/u

/** An unquoted string of whitespace only: what §1.3 rule 3 drops after a list or an object. */
export function isWhitespaceString(v: Val): boolean {
  return v instanceof Scalar && v.isUnquotedString() && WHITESPACE.test(v.raw)
}

const isIndexKey = (k: string): boolean => k.length <= 10 && CANONICAL_INT.test(k) && Number(k) <= I32_MAX

/**
 * S15.3–S15.5 numeric-key conversion of an object: the values of the canonical
 * non-negative integer keys, in key order. Undefined when no key is eligible
 * (an empty object included). When resolving under allowUnresolved a field may
 * still hold a kept stack (§8.2); it becomes that kept stack as an item.
 */
function numericObjToList(o: Obj, built: boolean): Lst | undefined {
  const eligible: Array<[number, Val]> = []
  for (const k of o.fieldKeys()) {
    if (isIndexKey(k)) { // no other field is read: a lazy merge puts only these together
      const st = o.getField(k)!.stack
      eligible.push([Number(k), st.length === 1 ? st[0]! : new Unresolved(undefined, undefined, st)])
    }
  }
  if (eligible.length === 0) return undefined
  eligible.sort((a, b) => a[0] - b[0])
  const list = new Lst(eligible.map(([, v]) => v), built)
  list.final = built && list.items.every(finished)
  return list
}

/**
 * True for an object that cannot become a list while parsing: an index key was
 * assigned more than once and what is below still counts (`{0 = 1, 0 = ${?x}}`).
 * A list item holds one value, so the join waits until the key is resolved.
 */
function indexKeyUndecided(o: Obj): boolean {
  for (const [k, s] of o.fields) if (s.stack.length > 1 && isIndexKey(k)) return true
  return false
}

function kind(v: Val): string {
  if (v instanceof Obj) return 'object'
  if (v instanceof Lst) return 'array'
  return 'scalar'
}

/**
 * §1.3: join the last built piece with `right`, in place.
 *
 * `meter` is undefined for the parse-time consolidation of §1.4. A side that is
 * still a substitution (or an object that cannot be converted to a list yet)
 * is then left as a separate piece, and the concatenation joins it once
 * resolved. `owned`: the last piece, when it is a list, is one that joins of
 * this concatenation made, so it is extended, not copied.
 */
function join(builder: Val[], right: Val, meter: FieldMeter | undefined, line: number, col: number, owned: boolean): void {
  const atParse = meter === undefined
  let left = builder[builder.length - 1]!
  if (isPending(left) || isPending(right)) {
    builder.push(right) // not joinable yet: kept as its own piece
    return
  }
  // Rule 0: an object next to a list is first converted to a list, a
  // substitution in it becoming an item: each join converts on its own, so the
  // next object does not merge into this one. The object after one that has to
  // wait (indexKeyUndecided) is kept apart as well.
  if (left instanceof Obj && right instanceof Lst) {
    if (atParse && indexKeyUndecided(left)) {
      builder.push(right)
      return
    }
    const converted = numericObjToList(left, !atParse)
    if (converted === undefined) throw sameKindError(left, right, line, col)
    left = converted
    owned = true
  } else if (left instanceof Lst && right instanceof Obj) {
    if (atParse && indexKeyUndecided(right)) {
      builder.push(right)
      return
    }
    const converted = numericObjToList(right, !atParse)
    if (converted === undefined) throw sameKindError(left, right, line, col)
    right = converted
  }
  if (left instanceof Obj && right instanceof Obj) {
    const below = builder[builder.length - 2]
    if (atParse && (below instanceof Lst || below instanceof Obj)) {
      // `left` waits to be converted (rule 0): `right` will meet a list too.
      const converted = indexKeyUndecided(right) ? right : numericObjToList(right, false)
      if (converted === undefined) throw sameKindError(below, right, line, col)
      builder.push(converted)
      return
    }
    // Rule 1: the right piece on top.
    builder[builder.length - 1] = fallback([right], [left], meter)[0]!
    return
  }
  if (left instanceof Lst && right instanceof Lst) {
    // Rule 2.
    const out = owned ? left : new Lst([...left.items], !atParse)
    for (const i of right.items) out.items.push(i)
    out.final = left.final && right.final
    builder[builder.length - 1] = out
    return
  }
  // Rule 3: only unquoted whitespace after a list or an object is dropped, at
  // parse time and when resolving alike (E5; Lightbend 1.4.10). Any other text
  // there falls through to rule 4, a type error.
  if ((left instanceof Lst || left instanceof Obj) && isWhitespaceString(right)) return
  // Rule 4: both are rendered to strings and joined.
  if (!(left instanceof Scalar) || !(right instanceof Scalar)) throw stringConcatError(left, right, line, col)
  builder[builder.length - 1] = new Scalar(left.raw + right.raw, 'string', true)
}

function stringConcatError(left: Val, right: Val, line: number, col: number): ResolveError {
  return new ResolveError(
    `cannot concatenate ${kind(left)} with ${kind(right)}: arrays and objects ` +
      'may not appear in string value concatenation (S10.13)',
    '',
    line,
    col,
  )
}

function sameKindError(left: Val, right: Val, line: number, col: number): ResolveError {
  return new ResolveError(
    `cannot concatenate ${kind(left)} with ${kind(right)}: value concatenation ` +
      'requires same-kind operands (S10.4)',
    '',
    line,
    col,
  )
}

/**
 * §1.3 / §1.4: join `pieces` left to right. One value remains unless a piece
 * is still a substitution (at parse time) or unresolved. A resolved piece is
 * never a Concat (it joins when it resolves), the parser never nests one, and
 * the resolver flattens a kept concatenation before it gets here (§8.2).
 * `meter` is the resolve's, undefined at parse time.
 */
export function consolidate(pieces: Val[], meter: FieldMeter | undefined, line = 0, col = 0): Val[] {
  const out: Val[] = []
  let own: Overlay | Lst | undefined // an overlay (resolve time) or a list this call made
  for (const q of pieces) {
    if (out.length === 0) {
      out.push(q)
    } else if (own instanceof Overlay && out[out.length - 1] === own && q instanceof Obj && !q.flag) {
      // Rule 1 again on an overlay this call built: put the right piece on
      // top of the same overlay instead of nesting one overlay per piece
      // (§10.2), so a long `${a} ${b} ${c} …` does not nest the call stack.
      own.pushTop(q)
    } else {
      const left = out[out.length - 1]
      join(out, q, meter, line, col, left === own)
      const made = out[out.length - 1]
      if (made !== left) {
        // unchanged (whitespace dropped, or our list extended): still ours.
        // Only what join just built (not an operand) is ours.
        const fresh = made !== q
        own = fresh && (made instanceof Lst || (meter !== undefined && made instanceof Overlay)) ? made : undefined
        if (own instanceof Overlay) own.chain = true // its fields are folded join by join
      }
    }
  }
  return out
}

/**
 * {@link consolidate} at parse time for pieces that are objects that merge (and
 * the whitespace rule 3 drops), or undefined when they are not. Each piece is
 * merged into one object, so N pieces join in O(N).
 */
export function joinObjects(pieces: readonly Val[]): Obj | undefined {
  const merges = (p: Val) => (p instanceof Obj ? !p.flag : isWhitespaceString(p))
  if (!(pieces[0] instanceof Obj) || !pieces.every(merges)) return undefined
  const out = new Obj(undefined, false, false)
  for (const p of pieces) {
    if (!(p instanceof Obj)) continue
    const todo: Merges = []
    mergeInto(out, p, todo)
    mergeAll(todo)
  }
  return out
}
