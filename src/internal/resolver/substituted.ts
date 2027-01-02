/**
 * §5.5: a substituted object does not carry ignored fallbacks (xx.hocon
 * `docs/resolution-model.md`; Lightbend 1.4.10 ConfigReference.java:113-122,
 * SimpleConfigObject.java:75-91, 244-284).
 *
 * The ignoresFallbacks flag is a merge instruction for the key whose history
 * held a non-object. It is not part of the value a substitution copies, so when
 * a `${}` resolves to an object, the result is {@link Substituted}: the same
 * object with every flag cleared, and, in an object that is not resolved yet
 * (a partial result under a restriction), every child that carries ignored
 * fallbacks replaced by a new reference to the same path. Fields are rewritten
 * only when asked for, so a lookup through the result touches only its path
 * (§10.2).
 */

import { type Task, run } from './task.js'
import { Obj, type Path, Slot, Subst, carriesStack, lazyRead } from './values.js'

/**
 * `base` as the substitution `subst` returns it, at `path`.
 *
 * A value that is already a {@link Substituted} carries no flag and no child
 * that carries one, so rewriting it again would change nothing but object
 * identity; it is used as it is (this keeps a chain of substituted objects
 * from nesting one wrapper per level), as py.hocon and the reference model do.
 */
export class Substituted extends Obj {
  private readonly cache = new Map<string, Slot | undefined>()
  private readonly _inner: Obj

  constructor(
    readonly base: Obj,
    readonly subst: Subst,
    readonly path: Path,
  ) {
    super(undefined, false)
    this._fields = undefined // built on first iteration
    this.final = base.final
    this._inner = base.inner
  }

  override get inner(): Obj {
    return this._inner
  }

  override get clear(): boolean {
    return true
  }

  // §5.5 distinguishes a resolved base (flags cleared) from an unresolved one
  // (carrying children deferred). getField applies the second form to both:
  // for a resolved base it gives the same children (every child object is
  // resolved, so it is rewritten, and no other child carries anything),
  // without asking whether the whole base is resolved, which would
  // materialize it (§10.2).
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
    const b = this.base
    const own: Slot | undefined = b.lazy ? yield b.fieldTask(k) : b.getField(k)
    let f = own
    if (f !== undefined) {
      const top = f.stack[0]!
      if (f.stack.length === 1 && top instanceof Obj) {
        // A child object goes through the same rule (flags cleared, or
        // deferred below it), unless it is unresolved and clean. One that is
        // already rewritten has nothing left to clear or defer.
        if (!(top instanceof Substituted)) {
          const resolved = (yield top.resolvedTask()) as boolean
          if (resolved || carriesStack(f.stack)) {
            // Only a reference made below it needs the path, and a resolved object gets none.
            const inner = new Substituted(top, this.subst, resolved ? [] : [...this.path, k])
            f = new Slot(k, [inner], f.pathSource, f.synth, f.origin)
          }
        }
      } else if (carriesStack(f.stack)) {
        // Any other child that carries ignored fallbacks is replaced by a
        // reference to the same path, resolved later like any other.
        const s = this.subst
        // Its marker identity is the document reference at the root of the
        // creation chain, with its path (§6.1).
        const ref = new Subst([...this.path, k], s.optional, s.prefixLen, false, s.line, s.col, s.root ?? s)
        f = new Slot(k, [ref], f.pathSource, true)
      }
    }
    if (f !== own) this.cache.set(k, f) // the base answers again for a field that is its own
    return f
  }

  override get fields(): Map<string, Slot> {
    if (this._fields === undefined) {
      const fields = new Map<string, Slot>()
      for (const k of this.fieldKeys()) fields.set(k, this.getField(k)!)
      this._fields = fields
    }
    return this._fields
  }

  override fieldKeys(): readonly string[] {
    return lazyRead(() => this.inner.fieldKeys()) // the rewrite keeps every key, in order
  }

  override nkeys(): number {
    return lazyRead(() => this.inner.nkeys())
  }

  override isResolved(): boolean {
    if (this._res === undefined) this._res = run(this.resolvedTask())
    return this._res
  }

  override *resolvedTask(): Task<boolean> {
    if (this._res === undefined) {
      const b = this.base
      this._res = (yield b.resolvedTask()) as boolean
    }
    return this._res
  }

  override unresolvedKeys(): Generator<string> {
    return this.base.unresolvedKeys() // the rewrite keeps each child resolved or not
  }

  override carries(): boolean {
    return false
  }

  override carryingKeys(): readonly string[] {
    return [] // every flag is cleared, and no child carries one (§5.5)
  }
}
