/**
 * §10.2 item 11: a resolved value resolved again (xx.hocon
 * `docs/resolution-model.md`).
 *
 * A {@link finished} value that is resolved has nothing left to resolve, so
 * resolving it again without a restriction gives a copy of it. Most copies are
 * only weighed and written out, which their base does as well, so the copy
 * makes each field when it is read. The fields have to be the copy's own: what
 * a view maps, which lookup meets itself and which entry was folded before go
 * by identity, so a slot that two places share can change a result.
 */

import { Substituted } from './substituted.js'
import { type Task, run } from './task.js'
import { Lst, Obj, Scalar, Slot, type Val, lazyRead } from './values.js'
import type { View } from './views.js'

/** The resolver's: what a walk of the base's slot `s` in `view` gives, from the memo (§5.3) or a new {@link copyOf}. */
export type CopyField = (s: Slot, view: View) => Val

/** `v`, finished and resolved, resolved again in `view`. */
export function copyOf(v: Val, view: View, copyField: CopyField): Val {
  if (v instanceof Lst) {
    // No lookup goes into a list: one of its own with the same items will do.
    const out = new Lst(v.items, true, v.source)
    out.final = true
    out.frozen = v.frozen
    out._res = true
    return out
  }
  return v instanceof Obj ? new Copied(v, view, copyField) : v
}

/** A finished, resolved object resolved again in `view`. */
export class Copied extends Obj {
  private readonly base: Obj
  private readonly _inner: Obj
  /** Below a §5.5 wrapper: no object reached through fields ignores fallbacks. */
  readonly clear: boolean
  private readonly cache = new Map<string, Slot>()

  constructor(
    base: Obj,
    private readonly view: View,
    private readonly copyField: CopyField,
  ) {
    if (base instanceof Copied) base = base.base
    super(undefined, base.flag)
    this.base = base
    this._inner = base.inner
    this.clear = base instanceof Substituted
    this._fields = undefined // built on first iteration
    this.final = true
    this._res = true
    this._inert = true // it holds nothing but scalars, resolved lists and such objects
  }

  override get inner(): Obj {
    return this._inner
  }

  override get lazy(): boolean {
    return true
  }

  override getField(k: string): Slot | undefined {
    return this._fields !== undefined ? this._fields.get(k) : (this.cache.get(k) ?? run(this.fieldTask(k)))
  }

  override *fieldTask(k: string): Task<Slot | undefined> {
    if (this._fields !== undefined) return this._fields.get(k)
    const held = this.cache.get(k)
    if (held !== undefined) return held
    const b = this.base
    const own: Slot | undefined = b.lazy ? yield b.fieldTask(k) : b.getField(k)
    if (own === undefined) return undefined
    const top = own.stack[0]!
    const f = new Slot(k, [top instanceof Scalar ? top : this.copyField(own, this.view)], own.pathSource)
    this.cache.set(k, f)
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
    return lazyRead(() => this.inner.fieldKeys())
  }

  override nkeys(): number {
    return lazyRead(() => this.inner.nkeys())
  }

  override isResolved(): boolean {
    return true
  }

  override *resolvedTask(): Task<boolean> {
    return true
  }

  override *unresolvedKeys(): Generator<string> {}

  override carries(): boolean {
    return lazyRead(() => this.base.carries())
  }

  override carryingKeys(): readonly string[] {
    return lazyRead(() => this.base.carryingKeys())
  }
}
