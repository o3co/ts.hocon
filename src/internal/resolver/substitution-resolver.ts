/**
 * Phase 2: resolve the model tree, top down and lazily.
 *
 * xx.hocon `docs/resolution-model.md` §3 (walking stacks, lookup, restricted
 * resolution), §6 (cycles, with E23 rule 1 in §6.3) and §7.2 (lookup
 * order and the environment). Views are in views.ts, the memo in memo.ts, the
 * merge rules in merge.ts and the §10.3 limits in limits.ts; this module only
 * decides *where* each of them is consulted and *what* is done with the
 * answer.
 *
 * A `${}` is resolved only when a value is taken out: the root object is
 * resolved field by field (§3.1), and a substitution resolves only the
 * ancestors on its path, each restricted to the next key (§3.3, §3.4).
 */

import { NotResolvedError, ResolveError } from '../../errors.js'
import { copyOf } from './copied.js'
import { Environment } from './env.js'
import { Limits } from './limits.js'
import { Memo } from './memo.js'
import { type Restriction, Restrictions } from './restriction.js'
import { Overlay, consolidate, fallback, foldEntries, isWhitespaceString } from './merge.js'
import { Substituted } from './substituted.js'
import { type Task, run } from './task.js'
import type { ResolveOptions } from './types.js'
import { pathToKey } from './utils.js'
import {
  Concat,
  Folded,
  Lst,
  MISSING,
  Missing,
  Obj,
  Partial,
  Patch,
  type Path,
  type PathSource,
  type Result,
  Scalar,
  Slot,
  type Stack,
  Subst,
  Unresolved,
  type Val,
  carriesStack,
  finished,
  hasPath,
  isResolved,
  pathKey,
  pathOf,
  stackIgnoresFallbacks,
  stackKey,
} from './values.js'
import { type Below, Empty, ROOT_VIEW, type Substitute, Substitutes, type View } from './views.js'

/**
 * §6.2: a re-entry, on its way out through the cycle's frames (§6.3, E23
 * rule 1). `kind` is `marker` for an active `(Subst, View)` needed again
 * (case a) and `empty` for a lookup that reached EMPTY (case b). `marker` is,
 * in case (a), the pair needed again; `empty` is, in case (b), the EMPTY
 * reached (its `owned`: the frames that end the cycle). `closing` is the
 * closing substitution, the first frame to see it, and `hops` the frames it
 * has passed outward (§10.3: none, with its own marker, is a self re-entry).
 * Not an Error: it never leaves the resolver, and a dense web of optional
 * cycles throws it often, so it carries no stack trace.
 */
class ReEntry {
  closing: Subst | undefined
  hops = 0

  constructor(
    readonly kind: 'marker' | 'empty',
    readonly marker?: string,
    readonly empty?: Empty,
  ) {}
}

/** What `find` gives: the leaf slot, and the EMPTY the walk reached as a re-entry (§4.4), if any. */
type Found = { slot: Slot | undefined; empty: Empty | undefined }

// Identities of stacks (plain arrays) for memo keys.
const stackIds = new WeakMap<Stack, number>()
let nextStackId = 0
function stackId(st: Stack): number {
  let id = stackIds.get(st)
  if (id === undefined) {
    id = ++nextStackId
    stackIds.set(st, id)
  }
  return id
}

export class SubstitutionResolver {
  private readonly memo = new Memo()
  private readonly restrictions = new Restrictions()
  private readonly substitutes = new Substitutes((entries) => foldEntries(entries, this.limits))
  // §3.5: a merged leaf rebuilt by another lookup is the same stack, interned
  // by its entry instances.
  private readonly interned = new Map<string, Stack>()
  // §5.5: one Substituted per (value, substitution).
  private readonly substituted = new Map<string, Substituted>()
  // §6.1: the active (Subst, View) pairs.
  private readonly active = new Set<string>()
  /** §10.3 and §10.4: what the resolve may build (read by the limit probes). */
  readonly limits: Limits
  private readonly env: Environment | undefined // undefined: not looked up
  // J7 (§5.3): > 0 while find descends again from the root through a kept stack.
  private raw = 0
  // J1 (v5): set when Lightbend's peek gave up in the current descent (child).
  private peekGaveUp = false
  private readonly allowUnresolved: boolean

  constructor(
    private readonly root: Obj,
    private readonly opts: ResolveOptions,
    written?: readonly Obj[],
  ) {
    this.limits = new Limits(root, opts.originDescription, written)
    this.env = opts.useSystemEnvironment !== false ? new Environment(opts.env) : undefined
    this.allowUnresolved = opts.allowUnresolved === true
  }

  /** §3.1: the root object, resolved in the root view. */
  resolve(): Obj {
    const result = run(this.resolveObj(this.root, ROOT_VIEW, undefined))
    this.limits.finished(result)
    return result
  }

  // ---------------------------------------------------------- §3.2 stacks

  /** §4.1: a slot's stack is its substitute when the view maps it. */
  private stackOf(slot: Slot, view: View): Substitute {
    return view.get(slot) ?? slot.stack
  }

  /**
   * §3.2 `valueOf(slot, view, restrict)`, with the stack memo of §5.3. The
   * caller has checked that the slot is not EMPTY in the view.
   */
  private *valueOf(slot: Slot, view: View, restrict: Restriction | undefined): Task<Result> {
    let st = this.stackOf(slot, view) as Stack
    const below = view.belowSlot(slot)
    const base = `${slot.id}|${stackId(st)}|${below}|`
    const full = this.memo.stack(`${base}-`)
    if (full !== undefined) {
      if (restrict === undefined) return full
      // A full result answers a restricted request, except for presence: a
      // path the full result lacks (at any depth) is decided by the restricted
      // walk, on the raw value (J2). And never during a second descent through
      // a kept stack (J7), so a leaf stays as the restriction leaves it.
      if (this.raw === 0 && hasPath(full, restrict.segments())) return full
    }
    const key = restrict === undefined ? `${base}-` : `${base}${restrict.key}`
    // Restricted results: the memo, or during a second descent (J7) that
    // descent's own memo only.
    const rawMemo = this.raw > 0 && restrict !== undefined
    if (restrict !== undefined) {
      const hit = rawMemo ? this.memo.rawStack(key) : this.memo.stack(key)
      if (hit !== undefined) return hit
    }
    // The walk (W1–W5): the entries top first, each folded under the result
    // so far, until the result ignores fallbacks.
    if (slot.synth && st.length > 1) {
      const ik = stackKey(st)
      const held = this.interned.get(ik)
      if (held === undefined) this.interned.set(ik, st)
      else st = held
    }
    let merged: Stack | undefined
    let hasUnresolved = false // merged holds an Unresolved entry, tracked as it grows
    let owned = false // merged is a list of this walk's own
    let own: Overlay | undefined // the walk's own merge overlay (§10.2)
    const folded = new Folded() // §10.2 item 9
    for (let i = 0; i < st.length; i++) {
      const e = st[i]!
      if (merged !== undefined && stackIgnoresFallbacks(merged)) break // W1 cut
      let r: Result
      if (e instanceof Subst || e instanceof Concat) {
        // W3 look-back: below this entry, the slot shows the rest of its stack
        // (a merged leaf by its path and entries, §3.5). A single entry makes
        // no view.
        const inner = st.length > 1 ? view.with(slot, this.substitutes.get(st, i + 1)) : view
        r = e instanceof Subst ? yield this.resolveSubst(e, inner, restrict) : yield this.resolveConcat(e, inner)
      } else if (merged !== undefined && shadowed(merged, e, merged.length > 1 && hasUnresolved)) {
        continue // W2 shadow skip
      } else if (e instanceof Obj) {
        r = yield this.resolveObj(e, view, restrict) // W4 forward
      } else {
        r = e instanceof Scalar ? e : yield this.resolveValue(e, view, restrict)
      }
      if (r instanceof Missing) continue // W5: a missing entry contributes nothing
      let rs = entries(r)
      if (merged !== undefined) {
        // §10.2 item 9: an inert entry already folded in this walk (the same
        // instance) adds nothing. Without this, a restricted walk over
        // twice-written aliases of a list kept both copies at every level
        // (2^n). A value that is not inert is folded again: its copy can be
        // reached by a look-back (rv159, rv160). Once a value kept unresolved
        // (§8.2) is met, nothing after it is skipped: the kept form keeps
        // every entry, as Lightbend writes it.
        rs = (yield* folded.fresh(rs)) as Stack
        if (rs.length === 0) continue
      }
      folded.add(rs)
      if (merged !== undefined && merged.length + rs.length > 2) this.limits.stackGrows(merged.length + rs.length, slot.path)
      if (merged === undefined) {
        merged = rs
        owned = false
        hasUnresolved = rs.some((x) => x instanceof Unresolved)
      } else if (
        merged.length === 1 &&
        rs.length === 1 &&
        merged[0] instanceof Obj &&
        rs[0] instanceof Obj &&
        !merged[0].flag
      ) {
        // F5 object over object: one overlay per walk, extended in place.
        if (merged[0] !== own) {
          own = new Overlay([merged[0]], this.limits)
          merged = [own]
          owned = true
        }
        own.append(rs[0])
        hasUnresolved = false
      } else if (merged.length > 1 || rs.length > 1 || rs[0] instanceof Unresolved || merged[0] instanceof Unresolved) {
        // F3 / F4 / F7 append (F2 cannot apply: W1 cut above), into a list of
        // the walk's own, so a long stack is not copied per entry (§10.2).
        if (!owned) {
          merged = [...merged]
          owned = true
        }
        for (const x of rs) {
          merged.push(x)
          if (x instanceof Unresolved) hasUnresolved = true
        }
      } else {
        merged = fallback(merged, rs, this.limits)
        owned = false
        hasUnresolved = merged.some((x) => x instanceof Unresolved) // one entry on each side: short
      }
    }
    if (merged === undefined) return MISSING
    if (merged.length > 1) this.limits.stack(merged.length, slot.path)
    let result: Val
    if (merged.length === 1) {
      result = merged[0]!
    } else if (restrict !== undefined) {
      result = new Partial(merged)
    } else {
      // Unrestricted, entries stay apart only when one is unresolved
      // (allowUnresolved): the stack stays unresolved, with every entry it
      // kept.
      const top = merged.find((x): x is Unresolved => x instanceof Unresolved)
      result = new Unresolved(top?.value, undefined, merged)
    }
    if (rawMemo) this.memo.putRawStack(key, result)
    else this.memo.putStack(key, result)
    return result
  }

  // ---------------------------------------------------------- §3.4 / §3.6 values

  private *resolveValue(v: Val, view: View, restrict: Restriction | undefined): Task<Result> {
    if (v instanceof Scalar) return v
    if (v instanceof Lst) {
      if (restrict !== undefined) return v // §3.4: a list is returned unchanged
      if (v.final && isResolved(v)) return copyOf(v, view, this.copyField)
      const items: Val[] = []
      for (const item of v.items) {
        const r: Result = item instanceof Scalar ? item : yield this.resolveValue(item, view, undefined)
        if (!(r instanceof Missing)) items.push(r) // §7.3: a missing item is dropped
      }
      const out = new Lst(items, true)
      out.final = items.every(finished)
      return out
    }
    if (v instanceof Obj) return yield this.resolveObj(v, view, restrict)
    if (v instanceof Subst) return yield this.resolveSubst(v, view, restrict)
    if (v instanceof Concat) return yield this.resolveConcat(v, view)
    // allowUnresolved: a memoized object can hold one as a leaf; reading it
    // again leaves it unresolved.
    if (v instanceof Unresolved) return v
    throw new ResolveError(`internal: cannot resolve ${v.constructor.name}`, '', 0, 0)
  }

  /** {@link valueOf} of the slot `s` of a finished, resolved object: a copy of its value (§10.2 item 11). */
  private readonly copyField = (s: Slot, view: View): Val => {
    const key = `${s.id}|${stackId(s.stack)}|${view.belowSlot(s)}|-`
    let v = this.memo.stack(key)
    if (v === undefined) {
      v = copyOf(s.stack[0]!, view, this.copyField)
      this.memo.putStack(key, v)
    }
    return v
  }

  private *resolveObj(o: Obj, view: View, restrict: Restriction | undefined): Task<Obj> {
    if (restrict === undefined) {
      // §3.6: every key in order; an EMPTY slot is absent (§4.3), a missing
      // value is omitted.
      if (o.final && ((yield o.resolvedTask()) as boolean)) return copyOf(o, view, this.copyField) as Obj
      const out = new Obj(undefined, o.flag)
      let final = true
      for (const [k, s] of o.fields) {
        if (this.stackOf(s, view) instanceof Empty) continue
        const r: Result = yield this.valueOf(s, view, undefined)
        if (r instanceof Missing) continue
        const st = entries(r)
        out.fields.set(k, new Slot(k, st, s.pathSource))
        final &&= st.every(finished)
      }
      out.final = final
      return out
    }
    const res = (yield* this.resolveObjRestricted(o, view, restrict)) as Obj
    return this.dropEmpty(res, view, restrict.head)
  }

  /**
   * §4.3 (dropempty): in a restricted result, a key other than the
   * restriction's own that the view maps to EMPTY is absent, as in an
   * unrestricted one [LB ResolveSource.replaceWithinCurrentParent(old, null)].
   * Only the view's EMPTY mappings are looked at, not the object's keys
   * (§10.2): a key is dropped when the result's field for the mapping's last
   * segment is the very slot the view maps.
   */
  private dropEmpty(res: Obj, view: View, k: string): Obj {
    for (const { path, sub } of view.emptyMappings()) {
      const last = path[path.length - 1]!
      if (last === k) continue
      const f = res.getField(last)
      if (f !== undefined && view.mappingOf(f) === sub) res = new Patch(res, last, undefined)
    }
    return res
  }

  private *resolveObjRestricted(o: Obj, view: View, restrict: Restriction): Task<Obj> {
    // §3.4: only key k changes, as a patch of the original (§10.2). An EMPTY
    // slot stays, so that find reaches it.
    const k = restrict.head
    const rest = restrict.rest()
    const child = o.getField(k)
    if (child === undefined) return o
    const st = this.stackOf(child, view)
    if (st instanceof Empty) return o
    if (rest === undefined) {
      // The leaf stays raw. If the view maps it, it carries the mapped stack
      // but is still the same slot (its origin; a merged leaf stays a merged
      // leaf, §10.1), so a merge sees the look-back and a further look-back
      // advances it.
      // fix158: slots below it that the view maps carry their mapped stacks
      // too, as in Lightbend's replaced tree [LB ResolveSource.java:206-287]:
      // a look-back's raw leaf then resolves later as the look-back view saw it.
      const below = view.pathsBelow(child.path)
      if (below.length > 0) {
        const nb = (yield this.bind(st, view, below, child.path.length)) as Stack
        if (nb !== st) return new Patch(o, k, new Slot(k, nb, child.pathSource, child.synth, child.origin))
      }
      if (st === child.stack) return o
      return new Patch(o, k, new Slot(k, st, child.pathSource, child.synth, child.origin))
    }
    const r: Result = yield this.valueOf(child, view, rest)
    if (r instanceof Missing) return new Patch(o, k, undefined)
    const slot = new Slot(k, entries(r), child.pathSource, true)
    // §10.2 item 10: this slot already holds the value restricted to `rest`,
    // and find (§3.3) descends into it and asks exactly that next, so record
    // it (in the memo valueOf reads, J7's own during a second descent).
    // Otherwise each step of a deep path re-walks every level below it. Only
    // a single-entry result is recorded: a multi-entry one is the slot's
    // stack, and a merged leaf is mapped by its entries (§3.5), so handing the
    // same instances to a second walk would change which views apply (rv161).
    if (!(r instanceof Partial)) {
      const key = `${slot.id}|${stackId(slot.stack)}|${view.belowSlot(slot)}|${rest.key}`
      if (this.raw > 0) this.memo.putRawStack(key, r)
      else this.memo.putStack(key, r)
    }
    return new Patch(o, k, slot)
  }

  /**
   * §3.4 (fix158): the stack `st` of a raw restricted leaf, with each slot
   * below it that the view maps (`paths`) replaced, inside a patch chain, by an
   * alias of that slot carrying the mapped stack. An EMPTY mapping is left as
   * it is, for find (§4.3). The same stack when nothing is mapped. `depth` is
   * the length of the path of st's slot: only the mapped paths' next segments
   * are looked at, never the objects' other keys (§10.2).
   */
  // Tasks, so that a deep chain of mapped slots runs on the trampoline, not
  // the engine's stack.
  private *bind(st: Stack, view: View, paths: readonly Path[], depth: number): Task<Stack> {
    const out: Val[] = []
    for (const e of st) out.push(e instanceof Obj ? ((yield this.bindObj(e, view, paths, depth)) as Obj) : e)
    return out.every((e, i) => e === st[i]) ? st : out
  }

  private *bindObj(o: Obj, view: View, paths: readonly Path[], depth: number): Task<Obj> {
    const prefixed = (p: Path, q: Path): boolean => q.every((seg, i) => p[i] === seg)
    let r = o
    for (const k of new Set(paths.filter((p) => p.length > depth).map((p) => p[depth]!))) {
      const g = o.getField(k)
      if (g === undefined) continue
      const gp = g.path
      if (!paths.some((p) => p.length >= gp.length && prefixed(p, gp))) continue
      const m = view.get(g)
      let nst: Stack
      if (m === undefined) nst = g.stack
      else if (m instanceof Empty) continue
      else nst = m
      if (paths.some((p) => p.length > gp.length && prefixed(p, gp))) nst = (yield this.bind(nst, view, paths, gp.length)) as Stack
      if (nst !== g.stack) r = new Patch(r, k, new Slot(k, nst, g.pathSource, g.synth, g.origin))
    }
    return r
  }

  /**
   * §1.3 with the concatenation memo of §5.2. Pieces resolve unrestricted,
   * even under a restriction (§3.4).
   */
  private *resolveConcat(c: Concat, view: View): Task<Result> {
    const key = `${c.id}|${view.below(c.fpath, true)}`
    const hit = this.memo.concat(key)
    if (hit !== undefined) return hit
    const resolved: Val[] = [] // to join
    const weighed: Val[] = [] // §10.3: each resolved piece, not joined
    for (const p of c.pieces) {
      const r: Result =
        p instanceof Subst
          ? yield this.resolveSubst(p, view, undefined)
          : p instanceof Scalar
            ? p
            : yield this.resolveValue(p, view, undefined)
      if (r instanceof Missing) continue // §1.3: an omitted optional piece
      // §8.2: a kept concatenation used as a piece is flattened into this
      // one, as Lightbend flattens nested concatenations: its known pieces
      // (joined as far as they went) then meet their new neighbours.
      if (r instanceof Unresolved && r.pieces !== undefined) {
        const more = r.weighed ?? r.pieces
        this.limits.keptGrows(weighed.length + more.length, c)
        for (const q of r.pieces) resolved.push(q)
        for (const q of more) weighed.push(q)
      } else {
        resolved.push(r)
        weighed.push(r)
      }
    }
    let result: Result = MISSING // every piece omitted
    if (resolved.some((p) => p instanceof Unresolved)) {
      // allowUnresolved (§8.2): kept, not joined, only when a piece is an
      // unresolved substitution or a kept stack (a kept concatenation was
      // flattened above). An object or a list that merely holds an unresolved
      // value is joined below like any other (dr49). The other pieces are
      // still resolved, so a cycle in them aborts, and each run of adjacent
      // known pieces is joined (E12: a type error among them still raises).
      // The joined runs are kept, as Lightbend keeps them, so objects merged
      // here are merged before a list next to the kept concatenation converts
      // them. Nothing is charged at a join (§10.3): the kept concatenation
      // weighs its resolved pieces one by one, not joined, when a lookup
      // returns it, and is counted that way here, before the joins (§10.4).
      this.limits.kept(weighed, c)
      //
      // dk2: the joins Lightbend still makes are checked left to right as
      // §1.3 joins them. A pending merge with an object on top that does not
      // carry ignored fallbacks joins like an object: an object after it
      // merges into it and leaves it pending (kept as it is, not joined), the
      // whitespace after it is dropped, and next to a list it is NotResolved
      // [LB ConfigConcatenation.join -> DefaultTransformer.java:83-93 keySet()
      // -> ConfigDelayedMergeObject.java:195-202].
      const pieces: Val[] = []
      let run: Val[] = []
      let prev: Val | undefined // the last piece as joined so far
      let pending = false // prev is a pending merge
      const endRun = (): void => {
        if (run.length > 1) {
          const joined = consolidate(run, this.limits, c.line, c.col)
          if (joined.length !== 1) throw new ResolveError('internal: concatenation did not join', '', c.line, c.col)
          pieces.push(joined[0]!)
          prev = joined[0]!
        } else if (run.length === 1) {
          pieces.push(run[0]!)
          prev = run[0]!
        }
        run = []
      }
      const notResolved = (): NotResolvedError =>
        new NotResolvedError(pathToKey(c.fpath), 'allowUnresolved: an unresolved merge with an object on top next to a list in a concatenation')
      for (const p of resolved) {
        if (p instanceof Unresolved) {
          endRun()
          const xp = pendingObject(p)
          if (xp && prev instanceof Lst) throw notResolved()
          pieces.push(p)
          prev = p
          pending = xp
          continue
        }
        if (pending) {
          if (p instanceof Lst) throw notResolved()
          if (p instanceof Obj || isWhitespaceString(p)) {
            pieces.push(p) // merged into the pending merge, or dropped: kept as it is
            continue
          }
        }
        run.push(p)
        pending = false
      }
      endRun()
      result = new Unresolved(c, pieces, undefined, weighed)
    } else if (resolved.length > 0) {
      this.limits.joined(resolved, c) // §10.3, §10.4: charged before the join
      const joined = consolidate(resolved, this.limits, c.line, c.col)
      if (joined.length !== 1) throw new ResolveError('internal: concatenation did not join', '', c.line, c.col)
      result = joined[0]!
    }
    const again = this.memo.concat(key) // first completed result wins
    if (again !== undefined) return again
    if (!(result instanceof Missing)) this.memo.putConcat(key, result) // MISSING is not stored
    return result
  }

  /**
   * §3.4 `child(v, key)`: descend one key of an object, or of the object
   * layers on top of a partial stack (§11 J1), folding the key's raw stacks
   * top first and stopping once the fold ignores fallbacks (W1).
   *
   * §8.2 / J7: under allowUnresolved, a kept unresolved value below an object
   * layer may still hold or hide the key. Reaching it before the fold ignores
   * fallbacks fails the lookup with NotResolved, which nothing catches
   * [LB 1.4.10 ConfigDelayedMergeObject.attemptPeekWithPartialResolve]. A
   * stack whose top entry is not an object is not an object: not found.
   */
  private child(v: Val, key: string, parent: PathSource, requested: Path): Slot | typeof GAVE_UP | undefined {
    if (v instanceof Obj) return v.getField(key)
    if (v instanceof Partial) {
      let st: Stack | undefined
      let merged = false
      for (let i = 0; i < v.stack.length; i++) {
        const layer = v.stack[i]!
        if (!(layer instanceof Obj)) {
          // The error names the whole path the lookup asked for, also when
          // the kept value blocks an earlier segment (as Lightbend does).
          if (layer instanceof Unresolved && i > 0) throw new NotResolvedError(
            pathToKey(requested),
            'allowUnresolved: a kept unresolved value on its path may hold or hide it',
          )
          // J1 (v5): a resolved non-object ends the objects. When the key's
          // stack collected so far holds a non-object entry and does not
          // ignore fallbacks, Lightbend's peek gives up: not found
          // [LB 1.4.10 ConfigDelayedMergeObject.java:263-275, 296-316].
          if (st !== undefined && !stackIgnoresFallbacks(st) && !st.every((x) => x instanceof Obj)) return GAVE_UP
          break
        }
        const f = layer.getField(key)
        if (f === undefined) continue
        if (st === undefined) st = f.stack
        else {
          this.limits.room(st.length + f.stack.length)
          st = fallback(st, f.stack, this.limits)
          merged = true
        }
        if (stackIgnoresFallbacks(st)) break // cut (W1): nothing below can contribute
      }
      if (st === undefined) return undefined
      if (merged) this.limits.mergedField(st.length)
      return new Slot(key, st, () => [...pathOf(parent), key], true)
    }
    return undefined
  }

  // ---------------------------------------------------------- §3.3 lookup

  /**
   * `find(path, view)`: the leaf slot, or undefined. `empty` is the EMPTY
   * substitute the walk reached when that counts as a re-entry (§4.4).
   */
  private *find(path: Path, view: View, s: Subst): Task<Found> {
    // J1 (v5): a path the peek gave up on in this view stays not found
    // [LB ResolveContext.java:149-227, MemoKey(root, path)]: keyed by (path,
    // view), never a value, and journalled like the memos (§5.3, §5.4). J7's
    // second descent keeps its own entries.
    const key = `${pathKey(path)}|${view.key}|${this.raw > 0 ? 1 : 0}`
    if (this.memo.notFound(key)) return { slot: undefined, empty: undefined }
    this.peekGaveUp = false
    let found: Found
    try {
      found = (yield this.descend(path, view, s)) as Found
    } catch (e) {
      this.peekGaveUp = false
      throw e
    }
    const gaveUp = this.peekGaveUp
    this.peekGaveUp = false
    if (found.slot === undefined && gaveUp) this.memo.putNotFound(key)
    return found
  }

  private *descend(path: Path, view: View, s: Subst): Task<Found> {
    let slot = this.root.getField(path[0]!)
    if (slot === undefined) return { slot: undefined, empty: undefined }
    for (let j = 0; ; j++) {
      const st = this.stackOf(slot, view)
      if (st instanceof Empty) {
        // §4.4 own-path exception: the slot's own reference, written in the
        // bottom entry, is simply not found.
        if (st.owned.has(s) && pathKey(s.path) === pathKey(slot.path)) return { slot: undefined, empty: undefined }
        // j5au (§4.4 / §8.2): under allowUnresolved a lookup that finds
        // nothing here is the undefined case §8.2 keeps (a required Subst
        // stays itself, an optional one is MISSING), not a re-entry
        // [LB ResolveSource.java:90-136].
        if (this.allowUnresolved) return { slot: undefined, empty: undefined }
        return { slot: undefined, empty: st }
      }
      if (j === path.length - 1) return { slot, empty: undefined }
      // Only the ancestors are resolved, each restricted to the rest.
      const v: Result = yield this.valueOf(slot, view, this.restrictions.of(path, j + 1))
      if (this.raw === 0 && isKeptPartial(v)) {
        // J7 (§5.3): a kept stack is judged on the stacks as the restriction
        // leaves them. Descend again from the root with no full result
        // answering a restricted request at any level, so what was resolved
        // first does not matter.
        this.raw++
        try {
          return yield this.descend(path, view, s)
        } finally {
          this.raw--
        }
      }
      if (v instanceof Missing) return { slot: undefined, empty: undefined }
      const nxt = this.child(v, path[j + 1]!, slot.pathSource, path)
      if (nxt === GAVE_UP) {
        this.peekGaveUp = true
        return { slot: undefined, empty: undefined }
      }
      if (nxt === undefined) return { slot: undefined, empty: undefined }
      slot = nxt
    }
  }

  // ---------------------------------------------------------- §6 substitutions

  /** §6.1 (with the substitution memo of §5.1) around the lookup of §7.2. */
  private *resolveSubst(s: Subst, view: View, restrict: Restriction | undefined): Task<Result> {
    if (s.isUndefined) return this.undefinedSubst(s)
    const hit = this.memo.subst(s)
    if (hit !== undefined) {
      const result = hit.result
      // While find descends again through a kept stack (§8.2, J7), an object,
      // a list or a kept stack never answers (a resolved list ignores
      // fallbacks, a raw one may not); a scalar or a value kept unresolved
      // still does.
      const again =
        restrict !== undefined &&
        ((this.raw > 0 && (result instanceof Obj || result instanceof Lst || isKeptStack(result))) ||
          (result instanceof Obj && !hasPath(result, restrict.segments())))
      if (!again) return result
      // §5.3 presence: decided by a restricted resolution in the view that
      // produced the memoized result.
      view = hit.view
    }
    // J7: a restricted result computed within a second descent answers only
    // such descents.
    const rawKey =
      this.raw > 0 && restrict !== undefined ? `${s.id}|${view.key}|${restrict.key}`
        : undefined
    if (rawKey !== undefined) {
      const hit = this.memo.rawSubst(rawKey)
      if (hit !== undefined) return hit
    }
    // §6.1: only document-slot mappings make a marker fresh (§3.5); a Subst
    // that §5.5 created is marked by its root document Subst and its path.
    const marker = `${s.markerId}|${view.slotKey}`
    if (this.active.has(marker)) throw new ReEntry('marker', marker) // §6.2 (a)
    this.limits.frameStarted(s) // §10.3: a lookup, counted while armed
    this.active.add(marker)
    let mark = this.memo.mark()
    let cycleBreak = false
    let r: Result
    try {
      // §7.2 steps 1–2: the full path, then (only if not found) the path as
      // written in an included file.
      let { slot, empty }: Found = yield this.find(s.path, view, s)
      if (slot === undefined && s.prefixLen > 0) {
        const second: Found = yield this.find(s.path.slice(s.prefixLen), view, s)
        slot = second.slot
        empty = empty ?? second.empty // §6.3: when both reach an EMPTY, the full path's
      }
      // §5.4: what find memoized is kept if the leaf's resolution re-enters.
      mark = this.memo.mark()
      if (slot === undefined) {
        const env = this.env?.lookup(s) // step 3
        if (env !== undefined) r = env
        else if (empty !== undefined) throw new ReEntry('empty', undefined, empty) // §6.2 (b)
        else r = this.undefinedSubst(s) // step 4
      } else {
        // The leaf resolves under the caller's restriction (§3.3). Found means
        // present: a found leaf that is MISSING never falls back to the
        // original path or the environment (#123).
        r = yield this.valueOf(slot, view, restrict)
        // dk2 (§8.2) [LB 1.4.10 ConfigReference.java:113-118]: a kept stack
        // that carries ignored fallbacks (§5.5) is not substituted: the
        // substitution stays itself. One that does not carry them is
        // substituted, and resolveConcat rejects it next to a list.
        const kst = keptStackEntries(r)
        if (this.allowUnresolved && kst !== undefined && carriesStack(kst)) r = new Unresolved(s)
        else if (r instanceof Obj) r = this.substitutedOf(r, s)
        if (r instanceof Missing && !s.optional) {
          if (!this.allowUnresolved) throw this.error(s, 'could not resolve substitution')
          r = new Unresolved(s)
        }
      }
      if (restrict === undefined && !(r instanceof Missing)) this.limits.lookedUp(r, s) // §10.3: what an unrestricted lookup built
    } catch (e) {
      if (!(e instanceof ReEntry)) throw e
      // Work done since the frame's mark is abandoned (§5.4), whether this
      // frame catches the re-entry or passes it on.
      this.memo.rollback(mark)
      e.closing ??= s
      // §6.3, E23 rule 1: the re-entry goes out through the cycle's frames,
      // from the closing one, and the first optional one that is not a
      // self-reference answered by rule 0 gives MISSING. A self re-entry (its
      // own marker, no other frame between: a one-member cycle) is caught by
      // its own optional frame, whether or not rule 0 answered it.
      const selfReentry = e.kind === 'marker' && e.marker === marker && e.hops === 0
      if (!s.optional || (!selfReentry && this.rule0Answered(s, view))) {
        // The cycle ends at the frame that first left the re-entered field:
        // in case (a) the re-entered substitution's own frame, in case (b) a
        // substitution written in the entry the EMPTY stands under, or else
        // the outermost frame (this one, when it is the only one active).
        if ((e.kind === 'marker' && e.marker === marker) || e.empty?.owned.has(s) === true || this.active.size === 1) {
          throw this.error(e.closing, 'circular substitution', 'is part of a cycle')
        }
        e.hops++
        throw e
      }
      r = MISSING
      cycleBreak = e.kind === 'marker'
      // §10.3: an optional break arms the limits, unless it is a self
      // re-entry (`x = ${?x}`); a break further out arms.
      this.limits.cycleBreak(selfReentry)
    } finally {
      this.active.delete(marker)
      this.limits.frameFinished() // the outermost frame closes the region
    }
    if (rawKey !== undefined && (!(r instanceof Missing) || cycleBreak)) this.memo.putRawSubst(rawKey, r)
    if (restrict === undefined || r instanceof Missing || isResolved(r)) {
      if (this.memo.hasSubst(s)) {
        // first completed result wins
        if (restrict === undefined) return this.memo.subst(s)!.result
        return r
      }
      // MISSING is remembered only when it broke a cycle (§5.1).
      if (!(r instanceof Missing) || cycleBreak) this.memo.putSubst(s, r, view)
    }
    return r
  }

  /**
   * §6.3: whether `s` is a self-reference answered by rule 0, which rule 1
   * never drops: `s` refers to a field (its own path, an ancestor's or a path
   * inside it) that `view` maps to the non-EMPTY substitute below the very
   * entry `s` is written in. Dropping it would drop the field's history.
   */
  private rule0Answered(s: Subst, view: View): boolean {
    for (const { path, sub } of view.mappings()) {
      if (sub.empty) continue
      const n = Math.min(s.path.length, path.length)
      let related = true
      for (let i = 0; i < n; i++) {
        if (s.path[i] !== path[i]) {
          related = false
          break
        }
      }
      // `owned` walks the entry, so it is asked last, only of a related field.
      if (related && sub.owned.has(s)) return true
    }
    return false
  }

  /** §5.5, once per (value, substitution): a rebuilt merged leaf then has the same entries (§3.5). */
  private substitutedOf(r: Obj, s: Subst): Substituted {
    if (r instanceof Substituted) return r // already rewritten (see Substituted)
    const key = `${r.id}|${s.id}`
    let held = this.substituted.get(key)
    if (held === undefined) {
      held = new Substituted(r, s, s.path)
      this.substituted.set(key, held)
    }
    return held
  }

  /** §7.2 step 4: nothing found anywhere. */
  private undefinedSubst(s: Subst): Result {
    if (s.optional) return MISSING
    if (s.listSuffix && this.env !== undefined) {
      const base = s.path.join('.')
      throw this.error(s, 'could not resolve substitution', `(no environment variables ${base}_0, ${base}_1, … set)`)
    }
    if (this.allowUnresolved) return new Unresolved(s)
    throw this.error(s, 'could not resolve substitution')
  }

  private error(s: Subst, what: string, detail = ''): ResolveError {
    const key = pathToKey(s.path) + (s.listSuffix ? '[]' : '')
    const origin = this.opts.originDescription ? `${this.opts.originDescription}: ` : ''
    return new ResolveError(`${origin}${what}: \${${key}}${detail ? ` ${detail}` : ''}`, key, s.line, s.col)
  }
}

/** A walk's result as stack entries: a multi-entry result (a partial stack, or an unresolved one) gives its entries. */
function entries(r: Val): Stack {
  if (r instanceof Partial) return r.stack
  if (r instanceof Unresolved && r.stack !== undefined) return r.stack
  return [r]
}

/** §8.2: a restricted (partial) result that keeps an unresolved value below an object entry (a kept stack). */
function isKeptPartial(v: Result): boolean {
  return v instanceof Partial && v.stack[0] instanceof Obj && v.stack.slice(1).some((x) => x instanceof Unresolved)
}

/** A kept merge stack (§8.2): a multi-entry result that keeps an unresolved value among its entries. */
function isKeptStack(r: Result): boolean {
  return r instanceof Unresolved && r.stack !== undefined
}

/** J1 (v5): what child gives when Lightbend's peek gives up on the key. */
const GAVE_UP: unique symbol = Symbol('gave up')

/** §8.2: a multi-entry stack with an entry kept unresolved is a kept stack. */
function keepsUnresolved(st: Stack): boolean {
  return st.length > 1 && st.some((x) => x instanceof Unresolved)
}

/** The entries of a result that is a kept stack (a restricted Partial or an unrestricted kept merge), else undefined. */
function keptStackEntries(r: Result): Stack | undefined {
  const st = r instanceof Partial ? r.stack : r instanceof Unresolved ? r.stack : undefined
  return st !== undefined && keepsUnresolved(st) ? st : undefined
}

/**
 * §8.2 (dk2): a kept multi-entry value with an object on top that does not
 * carry ignored fallbacks (Lightbend's ConfigDelayedMergeObject that its
 * ConfigReference substitutes, ConfigReference.java:113-118).
 */
function pendingObject(v: Unresolved): boolean {
  const st = v.stack
  return st !== undefined && st.length > 1 && st[0] instanceof Obj && !carriesStack(st)
}

/**
 * §3.2 W2: key k of the merged value (top first) ignores fallbacks: walking
 * the entries from the top, an object entry has k with a stack that ignores
 * fallbacks before the walk reaches an entry that is not an object. On a
 * single object that is its own field; on a kept stack it is Lightbend's peek
 * [LB 1.4.10 ConfigDelayedMergeObject.java:246-325].
 */
function peekIgnores(merged: Stack, k: string): boolean {
  for (const layer of merged) {
    if (!(layer instanceof Obj)) return false
    const f = layer.getField(k)
    if (f !== undefined && stackIgnoresFallbacks(f.stack)) return true
  }
  return false
}

/**
 * §3.2 W2: `e` is a non-empty object every key of which is shadowed by
 * `merged`: one object, or a kept stack (§8.2) with an object on top
 * (w2kept) [LB ConfigDelayedMerge.java:140-148; allKeysShadowed :183-197].
 * `keeps` is `keepsUnresolved(merged)`, from what the walk tracks as merged
 * grows (a rescan per entry made a long stack quadratic).
 */
function shadowed(merged: Stack, e: Val, keeps: boolean): boolean {
  if (!(merged[0] instanceof Obj)) return false
  if (merged.length !== 1 && !keeps) return false
  if (!(e instanceof Obj)) return false
  const fields = e.fields // e is a document entry: a plain object, never copied
  if (fields.size === 0) return false
  for (const k of fields.keys()) if (!peekIgnores(merged, k)) return false
  return true
}
