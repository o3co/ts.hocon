/**
 * Phase 2: resolve the model tree, top down and lazily.
 *
 * xx.hocon `docs/resolution-model.md` §3 (walking stacks, lookup, restricted
 * resolution), §6 (cycles, with the interim rule of §6.3) and §7.2 (lookup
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
import { Limits } from './limits.js'
import { Memo } from './memo.js'
import { type Restriction, Restrictions } from './restriction.js'
import { Overlay, consolidate, fallback, foldEntries } from './merge.js'
import { Substituted } from './substituted.js'
import type { ResolveOptions } from './types.js'
import { pathToKey } from './utils.js'
import {
  Concat,
  Lst,
  MISSING,
  Missing,
  Obj,
  Partial,
  Patch,
  type Path,
  type Result,
  Scalar,
  Slot,
  type Stack,
  Subst,
  Unresolved,
  type Val,
  hasPath,
  isResolved,
  pathKey,
  stackIgnoresFallbacks,
  stackKey,
} from './values.js'
import { Empty, ROOT_VIEW, type Substitute, Substitutes, type View } from './views.js'

/**
 * §6.2: a re-entry, caught by the innermost active substitution frame (§6.3).
 * `kind` is `marker` for an active `(Subst, View)` needed again (case a) and
 * `empty` for a lookup that reached EMPTY (case b). `marker` is, in case (a),
 * the pair needed again (§10.3: when it is the catching frame's own, the break
 * is a self re-entry). Not an Error: it never leaves the resolver, and a
 * dense web of optional cycles throws it often, so it carries no stack trace.
 */
class ReEntry {
  constructor(
    readonly kind: 'marker' | 'empty',
    readonly marker?: string,
  ) {}
}

/**
 * A step of the resolver that may need another: it yields the sub-task and is
 * resumed with the sub-task's result (or has its error thrown into it).
 * The resolver's recursion (a substitution's lookup resolves the slots on its
 * path, whose entries hold substitutions, …) runs through {@link run} instead
 * of the call stack, so a chain of substitutions as deep as the document
 * allows (aliases of aliases, a chain of overrides written top-down) never
 * exhausts the engine's stack. The sub-task's result type is not known to the
 * yield expression, so it is `any`: each call site names the type its callee
 * returns.
 */
type Task<T> = Generator<Task<unknown>, T, any>

/**
 * Run `task` to completion with an explicit stack of suspended tasks: one
 * engine frame per step, however deep the tasks nest. An error a task throws
 * is thrown into the task that started it, at its `yield`, so `try` /
 * `catch` / `finally` behave as for a call.
 */
function run<T>(task: Task<T>): T {
  const stack: Task<unknown>[] = [task]
  let input: unknown
  let thrown = false
  let error: unknown
  for (;;) {
    const top = stack[stack.length - 1]!
    let step: IteratorResult<Task<unknown>, unknown>
    try {
      step = thrown ? top.throw(error) : top.next(input)
    } catch (e) {
      stack.pop()
      if (stack.length === 0) throw e
      thrown = true
      error = e
      continue
    }
    thrown = false
    if (step.done) {
      stack.pop()
      if (stack.length === 0) return step.value as T
      input = step.value
    } else {
      stack.push(step.value)
      input = undefined
    }
  }
}

/** What `find` gives: the leaf slot, and whether the walk reached EMPTY (§4.4). */
type Found = { slot: Slot | undefined; reachedEmpty: boolean }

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
  private readonly substitutes = new Substitutes(foldEntries)
  // §3.5: a merged leaf rebuilt by another lookup is the same stack, interned
  // by its entry instances.
  private readonly interned = new Map<string, Stack>()
  // §5.5: one Substituted per (value, substitution).
  private readonly substituted = new Map<string, Substituted>()
  // §6.1: the active (Subst, View) pairs.
  private readonly active = new Set<string>()
  /** §10.3: the limits after a cycle break (read by the limit probes). */
  readonly limits: Limits
  private readonly useEnv: boolean
  // J7 (§5.3): > 0 while find descends again from the root through a kept stack.
  private raw = 0
  private readonly allowUnresolved: boolean

  /**
   * `documents` are the documents resolved together, which V of §10.3 counts
   * (default: the root alone).
   */
  constructor(
    private readonly root: Obj,
    private readonly opts: ResolveOptions,
    documents?: readonly Obj[],
  ) {
    this.limits = new Limits(documents ?? [root], opts.originDescription)
    this.useEnv = opts.useSystemEnvironment !== false
    this.allowUnresolved = opts.allowUnresolved === true
  }

  /** §3.1: the root object, resolved in the root view. */
  resolve(): Obj {
    return run(this.resolveObj(this.root, ROOT_VIEW, undefined))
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
    const below = view.below(slot.path)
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
    let owned = false // merged is a list of this walk's own
    let own: Overlay | undefined // the walk's own merge overlay (§10.2)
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
      } else if (merged !== undefined && shadowed(merged, e)) {
        continue // W2 shadow skip
      } else if (e instanceof Obj) {
        r = yield this.resolveObj(e, view, restrict) // W4 forward
      } else {
        r = e instanceof Scalar ? e : yield this.resolveValue(e, view, restrict)
      }
      if (r instanceof Missing) continue // W5: a missing entry contributes nothing
      let rs = entries(r)
      if (merged !== undefined) {
        // §10.2 item 9: an entry that is already in `merged` (the same
        // instance, e.g. two substitutions resolving to one memoized result)
        // adds nothing: folding a value under itself changes nothing.
        // Without this, a walk over twice-written aliases kept both copies at
        // every level (2^n entries). An entry kept unresolved (§8.2) is never
        // skipped: the kept form keeps every entry, as Lightbend writes it.
        const m = merged
        rs = rs.filter((x) => x instanceof Unresolved || !m.includes(x))
        if (rs.length === 0) continue
      }
      if (merged === undefined) {
        merged = rs
        owned = false
      } else if (
        merged.length === 1 &&
        rs.length === 1 &&
        merged[0] instanceof Obj &&
        rs[0] instanceof Obj &&
        !merged[0].flag
      ) {
        // F5 object over object: one overlay per walk, extended in place.
        if (merged[0] !== own) {
          own = new Overlay([merged[0]])
          merged = [own]
          owned = true
        }
        own.append(rs[0])
      } else if (merged.length > 1 || rs.length > 1 || rs[0] instanceof Unresolved || merged[0] instanceof Unresolved) {
        // F3 / F4 / F7 append (F2 cannot apply: W1 cut above), into a list of
        // the walk's own, so a long stack is not copied per entry (§10.2).
        if (!owned) {
          merged = [...merged]
          owned = true
        }
        for (const x of rs) merged.push(x)
      } else {
        merged = fallback(merged, rs, true)
        owned = false
      }
    }
    if (merged === undefined) return MISSING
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
      const items: Val[] = []
      for (const item of v.items) {
        const r: Result = item instanceof Scalar ? item : yield this.resolveValue(item, view, undefined)
        if (!(r instanceof Missing)) items.push(r) // §7.3: a missing item is dropped
      }
      return new Lst(items)
    }
    if (v instanceof Obj) return yield this.resolveObj(v, view, restrict)
    if (v instanceof Subst) return yield this.resolveSubst(v, view, restrict)
    if (v instanceof Concat) return yield this.resolveConcat(v, view)
    // allowUnresolved: a memoized object can hold one as a leaf; reading it
    // again leaves it unresolved.
    if (v instanceof Unresolved) return v
    throw new ResolveError(`internal: cannot resolve ${v.constructor.name}`, '', 0, 0)
  }

  private *resolveObj(o: Obj, view: View, restrict: Restriction | undefined): Task<Obj> {
    if (restrict === undefined) {
      // §3.6: every key in order; an EMPTY slot is absent (§4.3), a missing
      // value is omitted.
      const out = new Map<string, Slot>()
      for (const [k, s] of o.fields) {
        if (this.stackOf(s, view) instanceof Empty) continue
        const r: Result = yield this.valueOf(s, view, undefined)
        if (!(r instanceof Missing)) out.set(k, new Slot(k, entries(r), s.path))
      }
      return new Obj(out, o.flag)
    }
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
      if (st === child.stack) return o
      return new Patch(o, k, new Slot(k, st, child.path, child.synth, child.origin))
    }
    const r: Result = yield this.valueOf(child, view, rest)
    if (r instanceof Missing) return new Patch(o, k, undefined)
    const slot = new Slot(k, entries(r), child.path, true)
    // §10.2 item 10: this slot already holds the value restricted to `rest`,
    // and find (§3.3) descends into it and asks exactly that next, so record
    // it (in the memo valueOf reads, J7's own during a second descent).
    // Otherwise each step of a deep path re-walks every level below it.
    const key = `${slot.id}|${stackId(slot.stack)}|${view.below(slot.path)}|${rest.key}`
    if (this.raw > 0) this.memo.putRawStack(key, r)
    else this.memo.putStack(key, r)
    return new Patch(o, k, slot)
  }

  /**
   * §1.3 with the concatenation memo of §5.2. Pieces resolve unrestricted,
   * even under a restriction (§3.4).
   */
  private *resolveConcat(c: Concat, view: View): Task<Result> {
    const key = `${c.id}|${view.below(c.fpath, true)}`
    const hit = this.memo.concat(key)
    if (hit !== undefined) return hit
    const resolved: Val[] = []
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
      // then meet their new neighbours.
      if (r instanceof Unresolved && r.pieces !== undefined) for (const q of r.pieces) resolved.push(q)
      else resolved.push(r)
    }
    let result: Result = MISSING // every piece omitted
    if (resolved.some((p) => p instanceof Unresolved)) {
      // allowUnresolved (§8.2): kept, not joined, only when a piece is an
      // unresolved substitution or a kept stack (a kept concatenation was
      // flattened above). An object or a list that merely holds an unresolved
      // value is joined below like any other (dr49). The other pieces are
      // still resolved, so a cycle in them aborts, and each run of adjacent
      // known pieces is still joined to check its types (E12); those joins
      // are dropped. Nothing is charged at a join: the kept concatenation is
      // weighed by its pieces when a lookup returns it (§10.3).
      let run: Val[] = []
      for (const p of [...resolved, undefined]) {
        if (p === undefined || p instanceof Unresolved) {
          if (run.length > 1) consolidate(run, false, c.line, c.col)
          run = []
        } else {
          run.push(p)
        }
      }
      result = new Unresolved(c, resolved)
    } else if (resolved.length > 0) {
      this.limits.joined(resolved, c) // §10.3: charged before the join
      const joined = consolidate(resolved, false, c.line, c.col)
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
  private static child(v: Val, key: string, parent: Path, requested: Path): Slot | undefined {
    if (v instanceof Obj) return v.getField(key)
    if (v instanceof Partial) {
      let st: Stack | undefined
      for (let i = 0; i < v.stack.length; i++) {
        const layer = v.stack[i]!
        if (!(layer instanceof Obj)) {
          // The error names the whole path the lookup asked for, also when
          // the kept value blocks an earlier segment (as Lightbend does).
          if (layer instanceof Unresolved && i > 0) throw new NotResolvedError(
            pathToKey(requested),
            'allowUnresolved: a kept unresolved value on its path may hold or hide it',
          )
          break // J1: a resolved non-object ends the objects
        }
        const f = layer.getField(key)
        if (f === undefined) continue
        st = st === undefined ? f.stack : fallback(st, f.stack, true)
        if (stackIgnoresFallbacks(st)) break // cut (W1): nothing below can contribute
      }
      return st === undefined ? undefined : new Slot(key, st, [...parent, key], true)
    }
    return undefined
  }

  // ---------------------------------------------------------- §3.3 lookup

  /**
   * `find(path, view)`: the leaf slot, or undefined. `reachedEmpty` is true
   * when the walk reached an EMPTY slot that counts as a re-entry (§4.4).
   */
  private *find(path: Path, view: View, s: Subst): Task<Found> {
    let slot = this.root.getField(path[0]!)
    if (slot === undefined) return { slot: undefined, reachedEmpty: false }
    for (let j = 0; ; j++) {
      const st = this.stackOf(slot, view)
      if (st instanceof Empty) {
        // §4.4 own-path exception: the slot's own reference, written in the
        // bottom entry, is simply not found.
        if (st.owned.has(s) && pathKey(s.path) === pathKey(slot.path)) return { slot: undefined, reachedEmpty: false }
        return { slot: undefined, reachedEmpty: true }
      }
      if (j === path.length - 1) return { slot, reachedEmpty: false }
      // Only the ancestors are resolved, each restricted to the rest.
      const v: Result = yield this.valueOf(slot, view, this.restrictions.of(path, j + 1))
      if (this.raw === 0 && isKeptPartial(v)) {
        // J7 (§5.3): a kept stack is judged on the stacks as the restriction
        // leaves them. Descend again from the root with no full result
        // answering a restricted request at any level, so what was resolved
        // first does not matter.
        this.raw++
        try {
          return yield this.find(path, view, s)
        } finally {
          this.raw--
        }
      }
      if (v instanceof Missing) return { slot: undefined, reachedEmpty: false }
      const nxt = SubstitutionResolver.child(v, path[j + 1]!, slot.path, path)
      if (nxt === undefined) return { slot: undefined, reachedEmpty: false }
      slot = nxt
    }
  }

  // ---------------------------------------------------------- §6 substitutions

  /** §6.1 (with the substitution memo of §5.1) around the lookup of §7.2. */
  private *resolveSubst(s: Subst, view: View, restrict: Restriction | undefined): Task<Result> {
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
      let { slot, reachedEmpty }: Found = yield this.find(s.path, view, s)
      if (slot === undefined && s.prefixLen > 0) {
        const second: Found = yield this.find(s.path.slice(s.prefixLen), view, s)
        slot = second.slot
        reachedEmpty = reachedEmpty || second.reachedEmpty
      }
      // §5.4: what find memoized is kept if the leaf's resolution re-enters.
      mark = this.memo.mark()
      if (slot === undefined) {
        const env = this.fromEnv(s) // step 3
        if (env !== undefined) r = env
        else if (reachedEmpty) throw new ReEntry('empty') // §6.2 (b)
        else r = this.undefinedSubst(s) // step 4
      } else {
        // The leaf resolves under the caller's restriction (§3.3). Found means
        // present: a found leaf that is MISSING never falls back to the
        // original path or the environment (#123).
        r = yield this.valueOf(slot, view, restrict)
        if (r instanceof Obj) r = this.substitutedOf(r, s)
        if (r instanceof Missing && !s.optional) {
          if (!this.allowUnresolved) throw this.error(s, 'could not resolve substitution')
          r = new Unresolved(s)
        }
      }
      if (restrict === undefined && !(r instanceof Missing)) this.limits.lookedUp(r, s) // §10.3: what an unrestricted lookup built
    } catch (e) {
      if (!(e instanceof ReEntry)) throw e
      // §6.3 [interim]: the innermost active frame catches. Work done since
      // the frame's mark is abandoned (§5.4).
      this.memo.rollback(mark)
      if (!s.optional) throw this.error(s, 'circular substitution', 'is part of a cycle')
      r = MISSING
      cycleBreak = e.kind === 'marker'
      // §10.3: an optional break arms the limits, unless the substitution met
      // only itself (`x = ${?x}`).
      this.limits.cycleBreak(e.kind === 'marker' && e.marker === marker)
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

  /** §7.2 step 3 (E17): the full dotted path first, then the original. */
  private fromEnv(s: Subst): Val | undefined {
    if (!this.useEnv) return undefined
    const names = [s.path.join('.')]
    if (s.prefixLen > 0) names.push(s.path.slice(s.prefixLen).join('.'))
    if (s.listSuffix) {
      // S13c: NAME_0, NAME_1, … as a list; the first name whose _0 is set wins
      // entirely.
      for (const base of names) {
        if (this.envVar(`${base}_0`) === undefined) continue
        const items: Val[] = []
        for (let i = 0; ; i++) {
          const v = this.envVar(`${base}_${i}`)
          if (v === undefined) break
          items.push(new Scalar(v, 'string', true))
        }
        return new Lst(items)
      }
      return undefined
    }
    for (const name of names) {
      const value = this.envVar(name)
      if (value !== undefined) return new Scalar(value, 'string', true)
    }
    return undefined
  }

  /**
   * The environment variable `name`, or undefined when it is not set. Own keys
   * only: the environment is a plain object (process.env, or the caller's
   * `env`), so `env[name]` would answer `${?constructor}` or `${?toString}`
   * from Object.prototype (#228).
   */
  private envVar(name: string): string | undefined {
    return Object.prototype.hasOwnProperty.call(this.opts.env, name) ? this.opts.env[name] : undefined
  }

  /** §7.2 step 4: nothing found anywhere. */
  private undefinedSubst(s: Subst): Result {
    if (s.optional) return MISSING
    if (s.listSuffix && this.useEnv) {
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

/**
 * §3.2 W2: `e` is a non-empty object every key of which is already in the
 * single object `merged` with a stack that ignores fallbacks.
 */
function shadowed(merged: Stack, e: Val): boolean {
  if (merged.length !== 1 || !(merged[0] instanceof Obj)) return false
  if (!(e instanceof Obj)) return false
  const fields = e.fields // e is a document entry: a plain object, never copied
  if (fields.size === 0) return false
  const top = merged[0]
  for (const k of fields.keys()) {
    const s = top.getField(k)
    if (s === undefined || !stackIgnoresFallbacks(s.stack)) return false
  }
  return true
}
