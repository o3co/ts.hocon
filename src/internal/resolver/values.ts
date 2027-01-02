/**
 * Values of the resolution model (xx.hocon `docs/resolution-model.md` §1).
 *
 * The structure builder turns the AST into these values, the resolver walks
 * them, and `convert.ts` turns the result into the public `HoconValue` types.
 * Nothing outside `internal/resolver` sees them.
 *
 * - {@link Scalar}, {@link Lst}, {@link Obj}, {@link Subst}, {@link Concat} are
 *   the five value kinds of §1.1.
 * - {@link Slot} is the pair (object, key) that holds a **stack**: every
 *   assignment of the key that was not dropped, top (latest) first. A stack is
 *   a plain array and never contains a stack.
 * - An object is read through {@link Obj.getField} / {@link Obj.fieldKeys} /
 *   {@link Obj.fields}. Objects built while resolving are lazy (§10.2): the
 *   merge overlay (`Overlay` in merge.ts), the restricted {@link Patch}, and the
 *   §5.5 `Substituted`. They compute a field only when it is asked for, and the
 *   full field map only when the object is iterated.
 * - {@link Partial} is a multi-entry merged value. It exists only while
 *   resolving under a restriction (§3.4).
 * - {@link Unresolved} is what stays unresolved under `allowUnresolved` (§8.2).
 * - {@link MISSING} is "no value" (an undefined optional, an empty
 *   concatenation, a stack where nothing contributed).
 *
 * Identity matters: a {@link Subst} occurrence, a {@link Concat} and a
 * {@link Slot} are memoized and marked by instance (§5, §6). Every value and
 * slot therefore carries a unique numeric `id`, which the memo and view keys
 * use.
 */

import { ResolveError } from '../../errors.js'
import { MAX_VALUE_DEPTH } from '../depth.js'
import type { ScalarValueType } from '../../value.js'
import { type Task, run } from './task.js'

export type Path = readonly string[]

/**
 * A slot's path, or a function that makes it when first asked. A value tree
 * built from public values (a resolved Config merged again) gives each slot a
 * function of its parent's, so a deep tree costs O(1) per slot instead of a
 * copied path per slot (O(depth) each); a path is made only where something
 * reads it (a look-back view, a restricted lookup through it).
 */
export type PathSource = Path | (() => Path)

/** The path a {@link PathSource} names. */
export function pathOf(p: PathSource): Path {
  return typeof p === 'function' ? p() : p
}

let nextId = 0
/** A fresh identity for a value, a slot or a substitute. */
export function newId(): number {
  return ++nextId
}

/**
 * The most reads that may be nested through lazy objects (see
 * {@link lazyRead}). A field read and "resolved" run as tasks and are not
 * nested; what is left (listing or counting the keys of a chain of patches,
 * the carrying keys, an overlay's flag, the unresolved keys not found yet)
 * nests a few engine frames per level, so this stays well inside Node's
 * default stack.
 */
export const MAX_LAZY_NESTING = 1000

let lazyNesting = 0

/**
 * `read()`, one level deeper through lazy objects (§10.2: an overlay, a
 * patch, a §5.5 wrapper). A lazy object answers by asking the objects it
 * wraps. Its field reads and "resolved" run as tasks ({@link fieldTask},
 * {@link resolvedTask}), so a chain of them (an alias of an alias of …, each
 * resolving to a wrapper of the last) is read without nesting the engine's
 * stack. Its other reads nest, and go through here: more than
 * {@link MAX_LAZY_NESTING} nested ones fail the resolve with a
 * {@link ResolveError}, which nothing catches, instead of exhausting the
 * stack.
 */
export function lazyRead<T>(read: () => T): T {
  enterLazy()
  try {
    return read()
  } finally {
    lazyNesting--
  }
}

/**
 * Past {@link MAX_LAZY_NESTING}: a {@link ResolveError} to the caller. The
 * resolve entry points add the origin description (`withOrigin`).
 */
export class NestingError extends ResolveError {
  constructor(
    origin?: string,
    readonly kind: 'reads' | 'value' = 'reads',
  ) {
    super(
      `${origin ? `${origin}: ` : ''}` +
        (kind === 'reads'
          ? `resolution nested too deeply: more than ${MAX_LAZY_NESTING} nested reads through merged or substituted objects ` +
            '(shorten the chain of substitutions)'
          : `resolved value nested too deeply: more than ${MAX_VALUE_DEPTH} levels of objects and lists`),
      '',
      0,
      0,
    )
    this.name = 'NestingError'
  }

  /** The same error naming `origin`, if there is one. */
  withOrigin(origin: string | undefined): ResolveError {
    return origin ? new NestingError(origin, this.kind) : this
  }
}

/** The deepest a value may nest; defined, with why, in internal/depth. */
export { MAX_VALUE_DEPTH }

/** Enter one level of {@link lazyRead} (the hot reads, without a closure). Pair with {@link leaveLazy}. */
export function enterLazy(): void {
  if (lazyNesting >= MAX_LAZY_NESTING) throw new NestingError()

  lazyNesting++
}

/** Leave a level entered with {@link enterLazy}. */
export function leaveLazy(): void {
  lazyNesting--
}

/**
 * A lazy object's unresolved keys (§10.2 item 5), produced on demand by
 * `source` and kept: a key once found is never looked for again, so asking a
 * chain of lazy objects whether each is resolved, as the resolver does for
 * every restricted result, does not walk the chain again at every level.
 * Each key taken from `source` is one level deeper through lazy objects
 * ({@link lazyRead}).
 */
export class UnresolvedKeys {
  private readonly found: string[] = []
  private source: Iterator<string> | undefined
  private failed: { readonly error: unknown } | undefined

  constructor(source: Iterator<string>) {
    this.source = source
  }

  *keys(): Generator<string> {
    for (let i = 0; ; i++) {
      if (i < this.found.length) {
        yield this.found[i]!
        continue
      }
      if (this.failed !== undefined) throw this.failed.error // the source is spent: never answer from it
      const src = this.source
      if (src === undefined) return
      let step: IteratorResult<string>
      enterLazy()
      try {
        step = src.next()
      } catch (error) {
        this.failed = { error }
        throw error
      } finally {
        leaveLazy()
      }
      if (step.done === true) {
        this.source = undefined
        return
      }
      // Kept in the order found; yielded from `found` on the next turn (an
      // iteration that ran while this one waited may have kept keys first).
      this.found.push(step.value)
      i--
    }
  }
}

/**
 * A string, number, boolean or null. `raw` is the source text (or the joined
 * text of a concatenation). `quoted` records whether a string was written
 * quoted: only an unquoted whitespace string after a list or an object is
 * dropped by a concatenation (§1.3 rule 3).
 */
export class Scalar {
  readonly id = newId()
  constructor(
    readonly raw: string,
    readonly valueType: ScalarValueType,
    readonly quoted: boolean,
  ) {}

  isUnquotedString(): boolean {
    return this.valueType === 'string' && !this.quoted
  }
}

/**
 * A list. Each item is one value; items are not stacks. `built` is true for a
 * list made while resolving (a resolved document list, a join, a conversion),
 * false for one written in the document (§10.2 item 9: a document list is
 * inert even when it holds a substitution).
 */
export class Lst {
  readonly id = newId()
  /** Whether it is resolved, once asked of a built list (whose items never change). */
  _res: boolean | undefined
  /** {@link freeze} has been through the items. */
  frozen = false
  /** See {@link finished}. */
  final = false
  /** The list this is a copy of (§10.2 item 11), or itself: both have the same items. */
  readonly source: Lst
  constructor(
    readonly items: Val[],
    readonly built = false,
    source?: Lst,
  ) {
    this.source = source ?? this
  }
}

/**
 * §10.2 item 11: the result of an unrestricted resolve, and made of nothing
 * else. If it is resolved too, resolving it again only copies it, in every
 * view. A restricted object ({@link Patch}) is never finished: the field a
 * lookup put in stands for the document's, which a view may map. Known when the
 * value is made, as asking a whole tree costs 2^N on a value doubled N times.
 */
export function finished(v: Val): boolean {
  return v instanceof Scalar || ((v instanceof Lst || v instanceof Obj) && v.final)
}

/**
 * The pair (object, key) holding a stack (§1.1).
 *
 * `path` is the key's full path from the document root. `synth` is true for a
 * slot created while resolving (§3.5, a merged leaf): a view maps it by its
 * path and its entries ({@link content}), not by identity. `origin` is the
 * slot this slot stands for: itself, or the slot whose view-mapped stack it
 * carries through a restricted lookup (§3.4), or that a §5.5 rewrite derives
 * from. A derived slot keeps `synth`: an alias of a merged leaf is that merged
 * leaf, never a document slot (§10.1). A view maps a document slot through its
 * origin.
 */
export class Slot {
  readonly id = newId()
  readonly origin: Slot
  private _content: string | undefined
  private _stack: Stack
  // Entries put on top while building, oldest first (§10.2: a parse-time
  // append never copies the stack). They join `_stack` when it is read.
  private _tops: Val[] | undefined

  // The full path, or a function that makes it on first use (see PathSource).
  private _path: PathSource

  constructor(
    readonly key: string,
    stack: Stack,
    path: PathSource,
    readonly synth = false,
    origin?: Slot,
  ) {
    this._stack = stack
    this._path = path
    this.origin = origin ?? this
  }

  /** The key's full path from the document root (made on first use when it was given lazily). */
  get path(): Path {
    const p = this._path
    if (typeof p !== 'function') return p
    const made = p()
    this._path = made
    return made
  }

  /** The path as given, not made: a slot copied from this one shares it. */
  get pathSource(): PathSource {
    return this._path
  }

  /** The stack, top first. */
  get stack(): Stack {
    const tops = this._tops
    if (tops !== undefined) {
      const st: Stack = []
      for (let i = tops.length - 1; i >= 0; i--) st.push(tops[i]!)
      for (const x of this._stack) st.push(x)
      this._stack = st
      this._tops = undefined
    }
    return this._stack
  }

  set stack(st: Stack) {
    this._stack = st
    this._tops = undefined
  }

  /** The top entry, without joining pending tops (the builder's fallback). */
  get top(): Val {
    const tops = this._tops
    return tops !== undefined ? tops[tops.length - 1]! : this._stack[0]!
  }

  /** The number of entries, without joining pending tops. */
  get depth(): number {
    return this._stack.length + (this._tops?.length ?? 0)
  }

  /**
   * Put `entries` (top first) on top of the stack, while building. Never
   * mutates an array the slot shares: the pending tops join into a new array
   * when the stack is next read.
   */
  pushTops(entries: Stack): void {
    const tops = (this._tops ??= [])
    for (let i = entries.length - 1; i >= 0; i--) tops.push(entries[i]!)
  }

  /**
   * A merged leaf's identity besides its path (§3.5): the entry instances it
   * is built from. A slot derived from another (an alias of §3.4, a §5.5
   * rewrite) answers with its origin's, so it has the same identity. Only
   * asked for while resolving, when stacks no longer change.
   */
  content(): string {
    if (this.origin !== this) return this.origin.content()
    if (this._content === undefined) this._content = stackKey(this.stack)
    return this._content
  }
}

/** The entry instances of a stack, as a key. */
export function stackKey(st: Stack): string {
  let s = ''
  for (const x of st) s += `${x.id},`
  return s
}

/**
 * An object: an insertion-ordered map from key to {@link Slot}. `flag` is
 * ignoresFallbacks (§1.2), set only by the F6 rule of §2.1.
 *
 * `frozen` objects never change again, so "resolved" and "carries ignored
 * fallbacks" are computed once (§10.2). The structure builder makes its
 * objects unfrozen and freezes the tree when it is done ({@link freeze});
 * everything made while resolving is frozen from the start.
 */
export class Obj {
  readonly id = newId()
  protected _fields: Map<string, Slot> | undefined
  protected _flag: boolean
  frozen: boolean
  /** See {@link finished}. */
  final = false
  /**
   * What this is a wrapper of (`Substituted`, `Copied`, `Flagged`), or
   * itself. It has the same keys in the same order, and the same values once
   * this is resolved, so it is asked for what does not go by slots. Kept on
   * each wrapper: a chain of references wraps an object once per link.
   */
  get inner(): Obj {
    return this
  }
  /** This is, or is a wrapper of, a §5.5 result: no object reached through its fields ignores fallbacks. */
  get clear(): boolean {
    return false
  }
  _res: boolean | undefined
  _car: boolean | undefined
  _unres: string[] | undefined
  /** §10.2 item 9: whether every entry of every field is inert (see {@link inert}), once known. */
  _inert: boolean | undefined

  constructor(fields?: Map<string, Slot>, flag = false, frozen = true) {
    this._fields = fields ?? new Map()
    this._flag = flag
    this.frozen = frozen
  }

  get flag(): boolean {
    return this._flag
  }

  /** The full field map. A lazy object builds it on first use. */
  get fields(): Map<string, Slot> {
    return this._fields!
  }

  /** Whether the full field map exists yet (a lazy object builds it on first iteration; §10.2 tests). */
  get fieldsBuilt(): boolean {
    return this._fields !== undefined
  }

  getField(k: string): Slot | undefined {
    return this.fields.get(k)
  }

  /**
   * Whether this object answers by asking the objects it wraps (an overlay,
   * a patch, a §5.5 wrapper): a read through it then runs as a {@link Task},
   * so a chain of them is read without nesting the engine's stack.
   */
  get lazy(): boolean {
    return false
  }

  /** {@link getField} as a task (a lazy object asks the objects it wraps through theirs). */
  *fieldTask(k: string): Task<Slot | undefined> {
    return this.getField(k)
  }

  /** {@link isResolved} as a task: a lazy object inside it is asked through its own. */
  *resolvedTask(): Task<boolean> {
    if (this._res === undefined || !this.frozen) this._res = yield* resolvedTree(this)
    return this._res
  }

  /** The keys, in order. The list belongs to the object: callers do not change it. */
  fieldKeys(): readonly string[] {
    return [...this.fields.keys()]
  }

  /** The number of keys, without listing them where that costs (§10.2 item 7: the widest layer). */
  nkeys(): number {
    return this.fields.size
  }

  /** §1.2: every field holds one resolved entry. */
  isResolved(): boolean {
    if (this._res === undefined || !this.frozen) {
      // Without a task while no lazy object inside it still has to be asked.
      const g = resolvedTree(this)
      const step = g.next()
      if (step.done === true) this._res = step.value
      else {
        g.return(false)
        this._res = run(this.resolvedTask())
      }
    }
    return this._res
  }

  /**
   * The keys whose field is not a single resolved value (§10.2 item 5). A
   * plain object lists them once; an object built while resolving yields them
   * lazily, without building its field map.
   */
  *unresolvedKeys(): Generator<string> {
    if (this._unres === undefined || !this.frozen) {
      const out: string[] = []
      for (const [k, s] of this.fields) if (!fieldResolved(s)) out.push(k)
      this._unres = out
    }
    yield* this._unres
  }

  /** §5.5: flagged, or a child stack carries ignored fallbacks. */
  carries(): boolean {
    if (this._car === undefined || !this.frozen) this._car = this.flag || this.carryingKeys().length > 0
    return this._car
  }

  _carrying: string[] | undefined

  /** The keys whose stack carries ignored fallbacks (§5.5), listed once per frozen object. */
  carryingKeys(): readonly string[] {
    if (this._carrying === undefined || !this.frozen) {
      const out: string[] = []
      for (const [k, s] of this.fields) if (carriesStack(s.stack)) out.push(k)
      this._carrying = out
    }
    return this._carrying
  }
}

/**
 * §3.4 restricted object: `base` with one key replaced (`field`) or removed
 * (`field` undefined), without copying the other keys (§10.2).
 */
export class Patch extends Obj {
  constructor(
    readonly base: Obj,
    readonly key: string,
    readonly field: Slot | undefined,
  ) {
    super(undefined, base.flag)
    this._fields = undefined // built on first iteration
  }

  override get fields(): Map<string, Slot> {
    if (this._fields === undefined) {
      const out = new Map(lazyRead(() => this.base.fields))
      if (this.field === undefined) out.delete(this.key)
      else out.set(this.key, this.field)
      this._fields = out
    }
    return this._fields
  }

  override get lazy(): boolean {
    return true
  }

  override getField(k: string): Slot | undefined {
    if (k === this.key) return this.field
    return this.base.lazy ? run(this.fieldTask(k)) : this.base.getField(k)
  }

  override *fieldTask(k: string): Task<Slot | undefined> {
    if (k === this.key) return this.field
    const b = this.base
    return b.lazy ? yield b.fieldTask(k) : b.getField(k)
  }

  override *resolvedTask(): Task<boolean> {
    if (this._res === undefined) {
      // The replaced field first, as a task: patches nest as deep as a path.
      const st = this.field?.stack
      const top = st?.[0]
      if (st !== undefined && st.length > 1) this._res = false
      else if (top instanceof Obj && !((yield top.resolvedTask()) as boolean)) this._res = false
    }
    return this.isResolved() // from the unresolved keys, bounded by lazyRead
  }

  private _unresolved: UnresolvedKeys | undefined

  override unresolvedKeys(): Generator<string> {
    return (this._unresolved ??= new UnresolvedKeys(this.findUnresolved())).keys()
  }

  private *findUnresolved(): Generator<string> {
    // §10.2 item 5: only the replaced key can differ from the base, so no
    // field map is built.
    for (const k of this.base.unresolvedKeys()) if (k !== this.key) yield k
    if (this.field !== undefined && !fieldResolved(this.field)) yield this.key
  }

  override isResolved(): boolean {
    if (this._res === undefined) this._res = this.unresolvedKeys().next().done === true
    return this._res
  }

  // §10.2 items 6 and 7: like the unresolved keys, only the replaced key can
  // differ from the base, so the keys, their number and the carrying keys are
  // answered without building the field map (a restricted lookup through a
  // §5.5 substituted object asks "carries" per reader).
  private _keys: string[] | undefined

  override fieldKeys(): readonly string[] {
    if (this._keys === undefined) {
      const removed = this.field === undefined
      this._keys = lazyRead(() => this.base.fieldKeys()).filter((k) => k !== this.key || !removed)
    }
    return this._keys
  }

  private _nkeys: number | undefined

  override nkeys(): number {
    if (this._nkeys === undefined) {
      const removed = this.field === undefined && this.base.getField(this.key) !== undefined
      this._nkeys = lazyRead(() => this.base.nkeys()) - (removed ? 1 : 0)
    }
    return this._nkeys
  }

  override carryingKeys(): readonly string[] {
    if (this._carrying === undefined) {
      const out = lazyRead(() => this.base.carryingKeys()).filter((k) => k !== this.key)
      if (this.field !== undefined && carriesStack(this.field.stack)) out.push(this.key)
      this._carrying = out
    }
    return this._carrying
  }

  // Short-circuits: a restricted lookup asks it of a new patch per reader, so
  // the carrying-key list is built only for an overlay that asks for it.
  override carries(): boolean {
    if (this._car === undefined) {
      this._car =
        this.flag ||
        lazyRead(() => this.base.carryingKeys()).some((k) => k !== this.key) ||
        (this.field !== undefined && carriesStack(this.field.stack))
    }
    return this._car
  }
}

/**
 * One `${…}` / `${?…}` occurrence.
 *
 * `path` is the full path, relativized by an include (§7.1); `prefixLen` is
 * the number of segments the include added, so `path.slice(prefixLen)` is the
 * path as written. `listSuffix` marks `${X[]}` (S13c). `line` / `col` locate
 * it for error messages.
 */
export class Subst {
  readonly id = newId()
  /**
   * The cycle-marker identity (§6.1). A document Subst is marked by its
   * instance. One that §5.5 creates is marked by the document Subst at the
   * root of its creation chain together with its path (`root`), so a lookup
   * that a rewrite repeats is the same marker and re-enters (resolution-model
   * §11 J8 [o3co]; without it, `x = ${?d.k}` / `d = {k = ${?d.k} [1]} ${?a}`
   * / `d.k = [${?c}]` / `d = ${?d}` recursed without bound).
   */
  readonly markerId: string

  constructor(
    readonly path: Path,
    readonly optional: boolean,
    readonly prefixLen = 0,
    readonly listSuffix = false,
    readonly line = 0,
    readonly col = 0,
    readonly root?: Subst,
    /**
     * Nothing defines it, whatever the document holds at its path, so it is
     * not looked up: set by `replace.ts`, never by a parse.
     */
    readonly isUndefined = false,
  ) {
    this.markerId = root === undefined ? `${this.id}` : `${root.id}@${pathKey(path)}`
  }
}

/**
 * A value concatenation that still has a {@link Subst} among its pieces after
 * parse-time consolidation (§1.4). `fpath` is the path of the field the
 * concatenation is written in; the concatenation memo keys on the view's
 * mappings strictly below it (§5.2).
 */
export class Concat {
  readonly id = newId()
  constructor(
    readonly pieces: Val[],
    readonly fpath: Path,
    readonly line = 0,
    readonly col = 0,
  ) {}
}

/**
 * A merged value with several entries, top first (§3.2, §3.4). Produced only
 * by a stack walk under a restriction.
 */
export class Partial {
  readonly id = newId()
  constructor(readonly stack: Stack) {}
}

/**
 * What stays unresolved under `allowUnresolved` (§8.2): an undefined required
 * substitution, a kept concatenation, or a kept merge stack. It absorbs the
 * list item it appears in. `value` is the model value that could not be
 * resolved (undefined for a merge stack whose unresolved part is nested in an
 * entry).
 *
 * - A concatenation is kept only when one of its pieces is itself such a
 *   value. `pieces` are its resolved pieces, each run of known pieces joined,
 *   with a kept concatenation among them flattened in: a concatenation it is
 *   substituted into flattens them again, so its known pieces meet their new
 *   neighbours (as Lightbend flattens a partial concatenation). `weighed` are
 *   the same pieces not joined, which is what it weighs (§10.3).
 * - For a merge stack, `stack` is every entry an unrestricted walk kept, top
 *   first: entries stay apart only when one is or holds something unresolved,
 *   which neither merges nor ends the walk (§3.2; Lightbend's delayed merge
 *   goes on below it too). A field keeps them as its stack.
 */
export class Unresolved {
  readonly id = newId()
  constructor(
    readonly value: Subst | Concat | undefined,
    readonly pieces?: Val[],
    readonly stack?: Val[],
    /** A kept concatenation's resolved pieces, not joined: what it weighs (§10.3). */
    readonly weighed?: Val[],
  ) {}
}

/** The type of {@link MISSING}. */
export class Missing {
  readonly id = newId()
}

export const MISSING = new Missing()

export type Val = Scalar | Lst | Obj | Subst | Concat | Partial | Unresolved
export type Stack = Val[]
/** What resolving a value can give: a value or MISSING. */
export type Result = Val | Missing

/** A field holds a single resolved value. */
export function fieldResolved(s: Slot): boolean {
  return s.stack.length === 1 && isResolved(s.stack[0]!)
}

/** §1.2: no Subst and no stack with more than one entry anywhere inside. */
export function isResolved(v: Val): boolean {
  // Lists nested in lists are walked without recursion; an object answers for itself.
  if (v instanceof Scalar) return true
  const todo: Val[] = [v]
  const lists = new Lists()
  while (todo.length > 0) {
    const x = todo.pop()!
    if (x instanceof Lst ? !lists.open(x, todo) : !(x instanceof Obj && x.isResolved())) {
      if (v instanceof Lst && v.built) v._res = false
      return false
    }
  }
  lists.resolved()
  return true
}

/** The lists one walk met, each opened once: a list may stand in many places. */
class Lists {
  private readonly met = new Set<Lst>()

  /** Put what `l` holds besides scalars on `todo`. False when it is known not to be resolved. */
  open(l: Lst, todo: Val[]): boolean {
    if (l._res !== undefined) return l._res
    if (this.met.has(l)) return true
    this.met.add(l)
    for (const i of l.items) if (!(i instanceof Scalar)) todo.push(i)
    return true
  }

  /** All of them turned out resolved. */
  resolved(): void {
    for (const l of this.met) if (l.built) l._res = true
  }
}

/**
 * `root` is resolved: walked without recursion through plain objects and
 * lists, so a deeply nested document does not exhaust the stack. A lazy object
 * (overlay, patch, substituted) answers for itself, from its cache or through
 * its task, yielded to {@link run}, so a chain of lazy objects nested in plain
 * ones is not a nested call either. When the answer is yes, every frozen plain
 * object on the way is resolved too and remembers it.
 */
function* resolvedTree(root: Obj): Task<boolean> {
  const seen = new Set<Obj>()
  const lists = new Lists()
  const todo: Val[] = []
  for (const s of root.fields.values()) {
    if (s.stack.length !== 1) return false
    todo.push(s.stack[0]!)
  }
  while (todo.length > 0) {
    const v = todo.pop()!
    if (v instanceof Scalar) continue
    if (v instanceof Lst) {
      if (!lists.open(v, todo)) return false
      continue
    }
    if (v instanceof Obj && v.constructor === Obj) {
      if (v.frozen && v._res !== undefined) {
        if (!v._res) return false
        continue
      }
      if (seen.has(v)) continue // it stands in several places
      seen.add(v)
      for (const s of v.fields.values()) {
        if (s.stack.length !== 1) return false
        todo.push(s.stack[0]!)
      }
      continue
    }
    if (v instanceof Obj) {
      const r: boolean = v._res !== undefined ? v._res : yield v.resolvedTask()
      if (!r) return false
      continue
    }
    return false // a substitution, a concatenation, a partial stack
  }
  for (const o of seen) if (o.frozen) o._res = true
  lists.resolved()
  return true
}

/**
 * §1.2: a scalar always; a list when it is resolved; an object by its flag; a
 * substitution, a concatenation (and anything else) never.
 */
export function ignoresFallbacks(v: Val): boolean {
  if (v instanceof Scalar) return true
  if (v instanceof Lst) return isResolved(v)
  if (v instanceof Obj) return v.flag
  return false
}

/** §1.2: a stack ignores fallbacks exactly when its *last* entry does. */
export function stackIgnoresFallbacks(st: Stack): boolean {
  return ignoresFallbacks(st[st.length - 1]!)
}

/**
 * §5.5 "carries ignored fallbacks" for a stack: one entry carries it, or a
 * multi-entry stack ignores fallbacks or has an entry that carries it.
 * Scalars, lists, substitutions and concatenations never carry it.
 */
export function carriesStack(st: Stack): boolean {
  if (st.length === 1) return carries(st[0]!)
  return stackIgnoresFallbacks(st) || st.some(carries)
}

/** An entry carries ignored fallbacks; a lazy one answers one level deeper ({@link lazyRead}). */
function carries(e: Val): boolean {
  if (!(e instanceof Obj)) return false
  return e.lazy ? lazyRead(() => e.carries()) : e.carries()
}

/** §5.3 presence: whether a resolved value has the whole `path`. */
export function hasPath(v: Val, path: Iterable<string>): boolean {
  let cur: Val = v
  for (const k of path) {
    const s = cur instanceof Obj ? cur.getField(k) : undefined
    if (s === undefined || s.stack.length !== 1) return false
    cur = s.stack[0]!
  }
  return true
}

/**
 * Mark every object of a finished tree frozen (§10.2). A frozen object's
 * subtree is frozen already, so the walk stops there.
 */
export function freeze(v: Val): void {
  const todo: Val[] = [v]
  while (todo.length > 0) {
    const x = todo.pop()!
    if (x instanceof Obj) {
      if (x.frozen) continue
      x.frozen = true
      x._res = undefined // anything computed while it could still change
      x._car = undefined
      x._unres = undefined
      x._inert = undefined
      for (const s of x.fields.values()) for (const e of s.stack) todo.push(e)
    } else if (x instanceof Lst) {
      if (x.frozen) continue // one list of a source can be in many places
      x.frozen = true
      for (const i of x.items) todo.push(i)
    } else if (x instanceof Concat) {
      for (const p of x.pieces) todo.push(p)
    }
  }
}

/**
 * §10.2 item 9: a value that folding under itself cannot change, because it
 * holds no substitution or concatenation that a look-back could reach through
 * the stack holding it: a scalar; a document list (its items look back through
 * their own fields, never through the stack that holds the list); a list built
 * while resolving, when it is resolved (under allowUnresolved it may be a kept
 * form, which keeps every entry, as Lightbend writes it); an object every entry
 * of every field of which is inert. Walked without recursion; an object's
 * answer is kept (objects asked here are built or frozen: nothing changes).
 */
export function inert(v: Val): boolean {
  return run(inertTask(v))
}

/**
 * {@link inert} as a task: a lazy object's fields are read through its
 * {@link Obj.fieldTask}, so asking it of a chain of lazy objects does not nest
 * the engine's stack.
 */
export function* inertTask(v: Val): Task<boolean> {
  if (v instanceof Scalar) return true
  if (v instanceof Lst) return !v.built || isResolved(v)
  if (!(v instanceof Obj)) return false
  if (v._inert !== undefined) return v._inert
  const todo: Obj[] = [v]
  while (todo.length > 0) {
    const o = todo[todo.length - 1]!
    if (o._inert !== undefined) {
      todo.pop()
      continue
    }
    let ok = true
    let waiting = false
    for (const k of o.fieldKeys()) {
      const f: Slot = o.lazy ? yield o.fieldTask(k) : o.getField(k)!
      for (const e of f.stack) {
        if (e instanceof Obj) {
          if (e._inert === undefined) {
            todo.push(e)
            waiting = true
          } else if (!e._inert) ok = false
        } else if (!(e instanceof Scalar || (e instanceof Lst && (!e.built || isResolved(e))))) {
          ok = false
        }
        if (!ok) break
      }
      if (!ok) break
    }
    if (!ok) {
      o._inert = false
      todo.pop()
    } else if (!waiting) {
      o._inert = true
      todo.pop()
    }
  }
  return v._inert!
}

/**
 * The entries folded so far in one walk or one overlay field fold (§10.2
 * item 9), by identity, and whether a value kept unresolved was among them.
 * An entry may be skipped only while nothing kept was met, when it is inert
 * and is the same instance as one already folded (the same written occurrence
 * under the same memo key: the memo hands out one instance). Membership is a
 * map lookup, so each step stays O(1).
 */
export class Folded {
  // A few entries are scanned; past SMALL they are indexed in a set, so each
  // step stays O(1) on a long fold.
  private list: Val[] = []
  private set: Set<Val> | undefined
  private kept = false

  private has(x: Val): boolean {
    return this.set !== undefined ? this.set.has(x) : this.list.includes(x)
  }

  /** `entries` without those folding under themselves adds nothing to (a task: inertness may read lazy fields). */
  *fresh(entries: Stack): Task<Stack> {
    if (this.kept) return entries
    const out: Val[] = []
    for (const x of entries) {
      if (!(this.has(x) && ((yield* inertTask(x)) as boolean))) out.push(x)
    }
    return out
  }

  /** Whether all of `entries` add nothing (the overlay's whole-layer skip). */
  *allFolded(entries: Stack): Task<boolean> {
    if (this.kept) return false
    for (const x of entries) if (!(this.has(x) && ((yield* inertTask(x)) as boolean))) return false
    return true
  }

  /** Record `entries` as folded. */
  add(entries: Stack): void {
    this.kept ||= entries.some((x) => x instanceof Unresolved)
    if (this.kept) return // not asked any more
    for (const x of entries) {
      if (this.set !== undefined) this.set.add(x)
      else if (this.list.push(x) > SMALL) this.set = new Set(this.list)
    }
  }
}

const SMALL = 16

/** A path as a memo-key fragment (unambiguous for any segment text). */
export function pathKey(p: Path): string {
  return JSON.stringify(p)
}
