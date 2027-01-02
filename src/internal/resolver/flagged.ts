/**
 * A resolved object with the flag set (F6, xx.hocon `docs/resolution-model.md`
 * §2.1) over a wrapper: the same slots and everything that goes by them, without
 * asking for all of them. An object of many keys can get the flag in many places.
 */

import type { Task } from './task.js'
import { Obj, type Slot, lazyRead } from './values.js'

export class Flagged extends Obj {
  constructor(private readonly of: Obj) {
    super(undefined, true)
    this._fields = undefined // the base's
    this.final = of.final
    this._res = true // F6 is for a resolved object
    this._inert = of._inert
  }

  override get inner(): Obj {
    return this.of.inner
  }

  override get clear(): boolean {
    return this.of.clear
  }

  override get lazy(): boolean {
    return true
  }

  override get fields(): Map<string, Slot> {
    return lazyRead(() => this.of.fields)
  }

  override getField(k: string): Slot | undefined {
    return lazyRead(() => this.of.getField(k))
  }

  override *fieldTask(k: string): Task<Slot | undefined> {
    return this.of.lazy ? yield this.of.fieldTask(k) : this.of.getField(k)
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
    return true
  }

  override carryingKeys(): readonly string[] {
    return lazyRead(() => this.of.carryingKeys())
  }
}
