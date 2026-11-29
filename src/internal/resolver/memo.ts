/**
 * The resolve memo (xx.hocon `docs/resolution-model.md` §5).
 *
 * Per-resolve tables, none of which caches a value by path (§5.3 "never
 * cache values by path"):
 *
 * - `subst`: {@link Subst} occurrence -> result of its unrestricted
 *   resolution (§5.1), with the view it was computed in;
 * - `concat`: (Concat, mappings strictly below its field) -> result (§5.2);
 * - `stack`: (slot, stack in the view, mappings at or below the slot,
 *   restriction) -> result of the stack walk (§5.3);
 * - the J7 second descent's own `rawStack` / `rawSubst` (§5.3);
 * - `notFound` (J1, v5): (path, view, inside J7's second descent) -> the
 *   lookup is not found, because Lightbend's peek gave up there. Keyed by
 *   path, but never a value.
 *
 * Abandoned work (§5.4) is discarded by rolling back to a {@link Memo.mark}:
 * every write records its key in a journal, so a rollback costs only the
 * entries written since the mark (§10.2 item 4).
 */

import type { Result, Subst, Val } from './values.js'
import type { View } from './views.js'

type Table<K, V> = Map<K, V>

export class Memo {
  private readonly substs: Table<Subst, { result: Result; view: View }> = new Map()
  private readonly concats: Table<string, Val> = new Map()
  private readonly stacks: Table<string, Val> = new Map()
  // J7 (§5.3): restricted results computed during find's second descent
  // through a kept stack, reused only by such descents.
  private readonly rawStacks: Table<string, Val> = new Map()
  private readonly rawSubsts: Table<string, Result> = new Map()
  // §3.4 / J1 (v5): the (path, view) lookups that Lightbend's peek gave up
  // on: not found [LB ResolveContext.java:149-227, MemoKey(root, path)].
  private readonly notFounds: Table<string, true> = new Map()
  // Each journal entry deletes one key from one table.
  private readonly journal: Array<() => void> = []

  // ---- §5.4 rollback

  mark(): number {
    return this.journal.length
  }

  /** Discard every entry written since `mark`. */
  rollback(mark: number): void {
    while (this.journal.length > mark) this.journal.pop()!()
  }

  private write<K, V>(table: Table<K, V>, key: K, value: V): void {
    if (!table.has(key)) this.journal.push(() => table.delete(key))
    table.set(key, value)
  }

  // ---- §5.1 substitutions

  subst(s: Subst): { result: Result; view: View } | undefined {
    return this.substs.get(s)
  }

  hasSubst(s: Subst): boolean {
    return this.substs.has(s)
  }

  putSubst(s: Subst, result: Result, view: View): void {
    this.write(this.substs, s, { result, view })
  }

  // ---- §5.2 concatenations

  concat(key: string): Val | undefined {
    return this.concats.get(key)
  }

  putConcat(key: string, result: Val): void {
    this.write(this.concats, key, result)
  }

  // ---- §5.3 stacks

  stack(key: string): Val | undefined {
    return this.stacks.get(key)
  }

  putStack(key: string, result: Val): void {
    this.write(this.stacks, key, result)
  }

  // ---- J1 (v5): not-found lookups, never values (§5.3)

  notFound(key: string): boolean {
    return this.notFounds.has(key)
  }

  putNotFound(key: string): void {
    this.write(this.notFounds, key, true)
  }

  // ---- J7: the second descent's own memo (§5.3)

  rawStack(key: string): Val | undefined {
    return this.rawStacks.get(key)
  }

  putRawStack(key: string, result: Val): void {
    this.write(this.rawStacks, key, result)
  }

  rawSubst(key: string): Result | undefined {
    return this.rawSubsts.get(key)
  }

  putRawSubst(key: string, result: Result): void {
    this.write(this.rawSubsts, key, result)
  }
}
