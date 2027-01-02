/**
 * `resolveWith` (xx.hocon `docs/resolution-model.md` §8.4): the substitutions
 * of a document replaced by the values of a source.
 *
 * {@link replace} copies a document with the source's value (or the
 * environment's) in the place of each substitution. What comes out is a
 * document of its own, which the resolver resolves as any other; the source is
 * no part of it, so none of its keys can reach the result.
 *
 * One kind of substitution is not replaced: a look-back (`a = [1]`, then
 * `a = ${a} [2]` or `a += 2`) reads the document's own earlier assignments of
 * the field. A substitution is one when it is assigned to a field, alone or in
 * a concatenation; its path is that field or inside it; and something assigned
 * earlier may define the field (`x = ${o}`, then `x.a += 2`, too). Inside an
 * object it is not one for the field that holds the object, and inside a list
 * nothing is, however deep (`a = [1]`, then `a = [${a}]`, or
 * `a = [{ b = 1, b = ${a.b} }]`): Lightbend reads the source there.
 */

import { ResolveError } from '../../errors.js'
import { type Env, Environment } from './env.js'
import { Limits } from './limits.js'
import { consolidate, fallbackInto, joinObjects } from './merge.js'
import { type Task, run } from './task.js'
import { Concat, Lst, Obj, type Path, Scalar, Slot, Subst, type Val, freeze } from './values.js'

/**
 * What the document is made for.
 *
 * - `resolving`: to be resolved now. A required substitution that nothing
 *   defines is marked so, for the resolver not to look it up in the document.
 * - `keeping`: to be kept as what this resolve left (`allowUnresolved`), for a
 *   later one. Such a substitution stays as written, and the values are
 *   written and joined as a parse writes and joins them.
 */
export type MadeFor = 'resolving' | 'keeping'

/**
 * `document` with its substitutions replaced from `source`, then from `env`
 * (undefined: no environment lookup). `source` is a resolved tree whose
 * objects ignore no fallbacks (§5.5). An optional substitution that neither
 * defines is left out, as §1.3 and §3 leave out what is missing.
 */
export function replace(document: Obj, source: Obj, env: Env | undefined, madeFor: MadeFor): Obj {
  const out = run(new Replace(source, env && new Environment(env), madeFor, new Limits(document, undefined, [document, source])).object(document, [], NOTHING))
  freeze(out)
  return out
}

/** What is assigned to a field before the assignment the walk is in. */
type Earlier = {
  readonly any: boolean
  /** The last one is an object, or may become one: a scalar or a list hides what is assigned before it. */
  readonly object: boolean
  /** The field is inside a list, where nothing is looked back to. */
  readonly inList: boolean
}

const NOTHING: Earlier = { any: false, object: false, inList: false }
const IN_LIST: Earlier = { any: false, object: false, inList: true }

class Replace {
  constructor(
    private readonly source: Obj,
    private readonly env: Environment | undefined,
    private readonly madeFor: MadeFor,
    private readonly limits: Limits,
  ) {}

  /** `o`, assigned where `earlier` is what came before. */
  *object(o: Obj, path: Path, earlier: Earlier): Task<Obj> {
    const out = new Obj(undefined, o.flag, false)
    for (const [k, s] of o.fields) {
      const p = [...path, k]
      // For the fields of an object, only an object assigned before counts.
      let before: Earlier = { ...earlier, any: earlier.object }
      for (const v of [...s.stack].reverse()) {
        // An assignment left out is none to look back to.
        const next: Val | undefined = yield this.value(v, p, before)
        if (next === undefined) continue
        before = { ...before, any: true, object: mayBeAnObject(next) }
        const slot = out.fields.get(k)
        if (slot === undefined) out.fields.set(k, new Slot(k, [next], p))
        else if (this.madeFor === 'keeping' || (next instanceof Obj && slot.depth === 1 && slot.top instanceof Obj)) {
          fallbackInto(slot, [next]) // §2.2
        } else slot.pushTops([next])
      }
    }
    return out
  }

  /** `v`, assigned to the field at `path` alone or as a piece, replaced; or undefined when it is left out. */
  private *value(v: Val, path: Path, earlier: Earlier): Task<Val | undefined> {
    if (v instanceof Lst) return new Lst(yield this.each(v.items, path, IN_LIST))
    if (v instanceof Obj) return yield this.object(v, path, earlier)
    if (v instanceof Concat) {
      const pieces: Val[] = yield this.each(v.pieces, path, earlier)
      if (pieces.length === 0) return undefined
      const joined = this.madeFor === 'keeping' ? join(pieces, v, this.limits) : undefined
      return joined ?? new Concat(pieces, v.fpath, v.line, v.col)
    }
    if (v instanceof Subst) {
      const lookBack = earlier.any && !earlier.inList && path.every((k, i) => v.path[i] === k)
      return lookBack ? v : this.subst(v)
    }
    return v
  }

  private *each(vs: readonly Val[], path: Path, earlier: Earlier): Task<Val[]> {
    const out: Val[] = []
    for (const v of vs) {
      const next: Val | undefined = yield this.value(v, path, earlier)
      if (next !== undefined) out.push(next)
    }
    return out
  }

  /** §7.2: the full path, the path as written in an included file, the environment. */
  private subst(s: Subst): Val | undefined {
    let found = this.find(s.path)
    if (found === undefined && s.prefixLen > 0) found = this.find(s.path.slice(s.prefixLen))
    if (found === undefined) found = this.env?.lookup(s)
    if (found !== undefined || s.optional) return found
    if (this.madeFor === 'keeping') return s
    return new Subst(s.path, false, s.prefixLen, s.listSuffix, s.line, s.col, undefined, true)
  }

  private find(path: Path): Val | undefined {
    let v: Val | undefined = this.source
    for (const k of path) {
      v = v instanceof Obj ? v.getField(k)?.stack[0] : undefined
      if (v === undefined) return undefined
    }
    return v
  }
}

/** `v` is an object, or may become one. */
function mayBeAnObject(v: Val): boolean {
  // Judged by what the pieces join to (§1.3): a list makes it a list.
  if (v instanceof Concat) return !v.pieces.some((p) => p instanceof Lst) && v.pieces.some(mayBeAnObject)
  return !(v instanceof Scalar || v instanceof Lst)
}

/**
 * The value `pieces` join to (§1.4), or undefined: a piece is still a
 * substitution, or the pieces do not join, an error for the resolver to raise
 * if it gets there. Nor are they joined to more than a result may weigh (§10.4):
 * the resolve that came first did not fail, so a later assignment hides them.
 */
function join(pieces: Val[], c: Concat, limits: Limits): Val | undefined {
  if (pieces.some((p) => p instanceof Subst)) return undefined
  const objects = joinObjects(pieces)
  if (objects !== undefined) return objects
  if (!limits.fitsResult(pieces)) return undefined
  let joined: Val[]
  try {
    joined = consolidate(pieces, undefined, c.line, c.col)
  } catch (e) {
    if (!(e instanceof ResolveError)) throw e
    return undefined
  }
  if (joined.length !== 1) return undefined
  // A join shares slots with its pieces, here the source's: frozen, a write
  // on top copies them first.
  freeze(joined[0]!)
  return joined[0]
}
