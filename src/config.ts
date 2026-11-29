import { coerceBoolean, coerceNumber, readBytes, readDuration, readPeriod } from './coerce.js'
import type { ByteUnit, DurationUnit, Period } from './coerce.js'
import { ConfigError, NotResolvedError, ResolveError } from './errors.js'
// Referenced by {@link} in the resolve() docs.
import type { ResolutionLimitError } from './errors.js'
import { guardStackDepth } from './internal/depth.js'
import {
  type Tree,
  containsPlaceholders,
  Placeholder,
  partialRoot,
  pendingOf,
  pendingView,
  postOrder,
  probe,
  resolveTree,
  resolveWithTree,
  sameMarks,
  stripPlaceholders,
  treeFromValue,
  treeKeyShape,
  valContainsPlaceholders,
  withFallbackTree,
} from './internal/resolver/resolver.js'
import type { ResolveOptions as InternalResolveOptions } from './internal/resolver/types.js'
import { renderHoconFromRoot } from './render-hocon.js'
import { numericObjectToArray } from './value/numeric-array.js'
import type { HoconValue, ReadonlyHoconValue, ScalarValueType } from './value.js'

export class Config {
  /** @internal resolved flag: true when no substitution placeholders remain. */
  private readonly _resolved: boolean
  /** @internal base directory for re-runs (file-parsed configs). */
  readonly _parseBaseDir: string | undefined
  /** @internal origin description for error messages. */
  readonly _originDescription: string | undefined
  /** @internal The unresolved source tree, kept so a later resolve() / withFallback can start over from it. */
  readonly _resObjRoot: Tree | undefined
  /**
   * @internal The values as they stand now, each unresolved one a
   * placeholder: where the NotResolvedError checks look. After a partial
   * resolve (`allowUnresolved: true`) it differs from `_resObjRoot`, whose
   * resolved paths are stale. Built from `_resObjRoot` on first use otherwise.
   */
  private _pendingView: (HoconValue & { kind: 'object' }) | undefined
  /** @internal ResolveOptions stored for the resolve() call. */
  private readonly _resolveOpts: InternalResolveOptions | undefined
  /**
   * @internal The result of a resolve under allowUnresolved: its typed
   * getters and path lookups read the values as E12 decision 12 says (the
   * type first: an object, a list, a kept stack with an object on top, or a
   * path below a scalar or a list is a type error; a path passes through a
   * kept stack's top object only where the key's stack ignores fallbacks).
   */
  private readonly _kept: boolean
  /**
   * @internal resolveWith: the receiver's key shape (E12 decision 9, the one
   * filterByReceiverShape keeps to), which a path read through a kept stack
   * keeps to as well.
   */
  private readonly _shape: (HoconValue & { kind: 'object' }) | undefined

  constructor(
    private readonly root: HoconValue & { kind: 'object' },
    opts?: {
      resolved?: boolean
      parseBaseDir?: string
      originDescription?: string
      resObjRoot?: Tree
      pending?: HoconValue & { kind: 'object' }
      resolveOpts?: InternalResolveOptions
      kept?: boolean
      shape?: HoconValue & { kind: 'object' }
    }
  ) {
    this._resolved = opts?.resolved ?? true
    this._parseBaseDir = opts?.parseBaseDir
    this._originDescription = opts?.originDescription
    this._resObjRoot = opts?.resObjRoot
    this._pendingView = opts?.pending
    this._resolveOpts = opts?.resolveOpts
    this._kept = opts?.kept ?? false
    this._shape = opts?.shape
  }

  /** Returns true when the Config's value tree contains no unresolved
   *  substitution placeholders. Whole-config granularity (E12 decision 11). */
  isResolved(): boolean {
    return this._resolved
  }

  /** @internal Test-only: construct a resolved Config from a HoconValue. */
  static _fromResolvedValue(
    root: HoconValue & { kind: 'object' },
    opts?: { originDescription?: string }
  ): Config {
    return new Config(root, { resolved: true, originDescription: opts?.originDescription })
  }

  /** @internal Construct an unresolved Config carrying a ResObj tree.
   *  Used by parseStringWithOptions (deferred path) in T6. */
  static _fromUnresolvedResObj(
    tree: Tree,
    opts: {
      parseBaseDir?: string
      originDescription?: string
      resolved: boolean
      resolveOpts: InternalResolveOptions
    }
  ): Config {
    // The pending view is built once, here, and the partial root from it.
    const pending = pendingOf(tree, opts.originDescription)
    return new Config(stripPlaceholders(pending).stripped, {
      pending,
      resolved: opts.resolved,
      parseBaseDir: opts.parseBaseDir,
      originDescription: opts.originDescription,
      resObjRoot: tree,
      resolveOpts: opts.resolveOpts,
    })
  }

  get(path: string): unknown {
    const v = this.lookupNode(path)
    if (v === undefined) return undefined
    return hoconToJs(v)
  }

  /**
   * Returns the raw {@link HoconValue} node at `path` as a deeply-immutable
   * {@link ReadonlyHoconValue} view, or `undefined` if the path is absent. Unlike
   * `get` (which decodes to a plain JS value), this exposes the value tree for
   * structural introspection via the `value.ts` accessors (`asString`, `asObject`,
   * `isScalar`, …).
   *
   * `getValue('')` returns the root object node.
   *
   * Throws {@link NotResolvedError} when the node (or its subtree) is unresolved:
   * the `HoconValue` union has no placeholder variant, so an unresolved value
   * cannot be represented. This matches `getConfig` / `getList`.
   */
  getValue(path: string): ReadonlyHoconValue | undefined {
    const v = this.lookupNode(path)
    if (v === undefined) {
      // Absent: a placeholder leaf is omitted from the partial root, so an
      // unresolved scalar reads as "missing" — distinguish it from a genuinely
      // absent path (matches the typed scalar getters' requireScalar branch).
      if (!this._resolved && this._subtreeHasPlaceholders(path)) {
        throw new NotResolvedError(path)
      }
      return undefined
    }
    // A present scalar is always a concrete literal/resolved value (placeholder
    // scalars are omitted, never present) — return it without the placeholder
    // check, matching getString/getNumber. A present object/array container may
    // still hide placeholder children omitted from the partial root, so apply
    // the subtree check there, matching getConfig/getList.
    if (v.kind !== 'scalar' && !this._resolved && this._subtreeHasPlaceholders(path)) {
      throw new NotResolvedError(path)
    }
    return v
  }

  /**
   * The scalar at `path` as its text: a number or boolean comes back as written
   * (`8080`, `true`).
   *
   * @throws {@link NotResolvedError} when the value is an unresolved substitution.
   * @throws {@link ConfigError} when `path` is missing or is not a scalar, or the value is
   *   `null`.
   */
  getString(path: string): string {
    const v = this.requireScalar(path)
    // HOCON spec L1252 (S17.6): null → any non-null type is an error. The
    // other typed getters (getNumber, getBoolean, getDuration, …) already
    // reject `null`-valueType scalars via their coerce/check paths; getString
    // previously returned the raw `"null"` string. Reject here for parity.
    if (v.valueType === 'null') {
      throw new ConfigError(`expected string at ${path}, got ${v.valueType}`, path)
    }
    return v.raw
  }

  /**
   * The scalar at `path` as a number. A string that reads as a decimal number
   * (`"8080"`, `"1.5e3"`) is accepted.
   *
   * @throws {@link NotResolvedError} when the value is an unresolved substitution.
   * @throws {@link ConfigError} when `path` is missing or is not a scalar, or the value is not a
   *   number.
   */
  getNumber(path: string): number {
    const v = this.requireScalar(path)
    const coerced = coerceNumber(v.raw)
    if (coerced !== undefined) return coerced
    throw new ConfigError(`expected number at ${path}, got ${v.valueType}`, path)
  }

  /**
   * The scalar at `path` as a boolean: `true` / `yes` / `on` and `false` /
   * `no` / `off`, in any case.
   *
   * @throws {@link NotResolvedError} when the value is an unresolved substitution.
   * @throws {@link ConfigError} when `path` is missing or is not a scalar, or the value is not one
   *   of those words.
   */
  getBoolean(path: string): boolean {
    const v = this.requireScalar(path)
    const coerced = coerceBoolean(v.raw)
    if (coerced !== undefined) return coerced
    throw new ConfigError(`expected boolean at ${path}, got ${v.valueType}`, path)
  }

  /**
   * The duration at `path` in `unit` (default `ms`): a string with a unit
   * (`"30s"`, `"1.5h"`), or a number or unit-less string, which is
   * milliseconds. The number is read exactly and rounded once in `unit` (E20).
   * Negative durations are allowed.
   *
   * @throws {@link NotResolvedError} when the value is an unresolved substitution.
   * @throws {@link ConfigError} when `path` is missing or is not a string or number, the text is
   *   not a duration, or the result is not a finite number (E21).
   */
  getDuration(path: string, unit?: DurationUnit): number {
    const v = this.requireScalar(path)
    if (v.valueType !== 'string' && v.valueType !== 'number') {
      throw new ConfigError(`expected duration at ${path}, got ${v.valueType}`, path)
    }
    const reading = readDuration(v.raw, unit)
    if (reading.ok) return reading.value
    // One case per problem readDuration reports; tsc flags a problem it starts reporting.
    switch (reading.problem) {
      case 'invalid':
        throw new ConfigError(`invalid duration at ${path}: ${JSON.stringify(v.raw)}`, path)
      case 'overflow':
        throw new ConfigError(`duration overflows the representable range at ${path}: ${JSON.stringify(v.raw)}`, path)
    }
  }

  /**
   * The byte size at `path` in `unit` (default `B`): a string with a unit
   * (`"64KiB"`, `"1.5MB"`), or a number or unit-less string, which is bytes.
   * The exact size is truncated toward zero to whole bytes, then converted to
   * `unit` (E20).
   *
   * @throws {@link NotResolvedError} when the value is an unresolved substitution.
   * @throws {@link ConfigError} when `path` is missing or is not a string or number, the text is
   *   not a byte size, the size is negative, or it exceeds 2^53-1 bytes (the
   *   largest integer a JS number holds exactly).
   */
  getBytes(path: string, unit?: ByteUnit): number {
    const v = this.requireScalar(path)
    if (v.valueType !== 'string' && v.valueType !== 'number') {
      throw new ConfigError(`expected byte size at ${path}, got ${v.valueType}`, path)
    }
    const reading = readBytes(v.raw, unit)
    if (reading.ok) return reading.value
    switch (reading.problem) {
      case 'invalid':
        throw new ConfigError(`invalid byte size at ${path}: ${JSON.stringify(v.raw)}`, path)
      case 'negative':
        throw new ConfigError(`byte size must be non-negative at ${path}: ${JSON.stringify(v.raw)}`, path)
      case 'overflow':
        throw new ConfigError(
          `byte size overflows the representable range at ${path}: ${JSON.stringify(v.raw)}`,
          path,
        )
    }
  }

  /**
   * The calendar period at `path` (`7d`, `2w`, `3m`, `1y`; a bare integer is
   * days). Integer only, unlike {@link getDuration} / {@link getBytes}.
   *
   * @throws {@link NotResolvedError} when the value is an unresolved substitution.
   * @throws {@link ConfigError} when `path` is missing or is not a string or number, or the text
   *   is not a period.
   */
  getPeriod(path: string): Period {
    const v = this.requireScalar(path)
    if (v.valueType !== 'string' && v.valueType !== 'number') {
      throw new ConfigError(`expected period at ${path}, got ${v.valueType}`, path)
    }
    const reading = readPeriod(v.raw)
    if (reading.ok) return reading.value
    // One case per problem readPeriod reports; tsc flags a problem it starts reporting.
    switch (reading.problem) {
      case 'invalid':
        throw new ConfigError(`invalid period at ${path}: ${JSON.stringify(v.raw)}`, path)
    }
  }

  /**
   * The object at `path` as a Config of its own, with paths relative to it.
   *
   * @throws {@link NotResolvedError} when the object holds an unresolved substitution.
   * @throws {@link ConfigError} when `path` is missing or is not an object.
   */
  getConfig(path: string): Config {
    const v = this.lookupNode(path)
    if (v === undefined) {
      if (!this._resolved && this._subtreeHasPlaceholders(path)) {
        throw new NotResolvedError(path)
      }
      throw new ConfigError(`path not found: ${path}`, path)
    }
    if (v.kind !== 'object') throw new ConfigError(`expected object at ${path}`, path)
    // T2: even when a partial value was found, the underlying ResObj subtree may
    // contain unresolved placeholders (omitted from the partial root). Throw
    // NotResolvedError when the subtree at this path is unresolved.
    if (!this._resolved && this._subtreeHasPlaceholders(path)) {
      throw new NotResolvedError(path)
    }
    // The subtree check above passed, so nothing under `path` is unresolved.
    return new Config(v, { resolved: true })
  }

  /**
   * The list at `path` as plain values (see {@link get}). An object with integer
   * keys (`"0"`, `"1"`, …) is read as a list too, in key order with gaps closed
   * up; its other keys are ignored (S15).
   *
   * @throws {@link NotResolvedError} when the list holds an unresolved substitution.
   * @throws {@link ConfigError} when `path` is missing or is not a list.
   */
  getList(path: string): unknown[] {
    const v = this.lookupNode(path)
    if (v === undefined) {
      if (!this._resolved && this._subtreeHasPlaceholders(path)) {
        throw new NotResolvedError(path)
      }
      throw new ConfigError(`path not found: ${path}`, path)
    }
    // T2: check _resObjRoot subtree for unresolved placeholders in the array case.
    // (T1 handles the case where the array field is omitted from the partial root;
    // this guard handles the case where the field IS present but sub-paths of a
    // returned object in the list would be unresolved — belt-and-suspenders.)
    if (!this._resolved && this._subtreeHasPlaceholders(path)) {
      throw new NotResolvedError(path)
    }
    // S15: if the value is a numerically-keyed object, convert to array before type check.
    // Empty objects and objects with no eligible integer keys return null → fall through to error.
    if (v.kind === 'object') {
      const converted = numericObjectToArray(v)
      if (converted !== null) return converted.map(item => hoconToJs(item))
    }
    if (v.kind !== 'array') throw new ConfigError(`expected array at ${path}`, path)
    return v.items.map(item => hoconToJs(item))
  }

  /**
   * Whether `path` is present. A path whose value is still an unresolved
   * substitution is present too (`true`, no throw), as in go.hocon; reading it
   * throws {@link NotResolvedError}. A path *under* such a value is not known
   * yet and answers `false`.
   */
  has(path: string): boolean {
    if (this.lookupNode(path) !== undefined) return true
    return !this._resolved && this._unresolvedTreeHas(path)
  }

  keys(): string[] {
    return [...this.root.fields.keys()]
  }

  withFallback(fallback: Config | undefined): Config {
    if (fallback == null) return this

    // Merges the unresolved *source* trees (§8.3): after a partial resolve,
    // the result starts over from the source, so a path that had resolved
    // reads as unresolved again until the next resolve(), which gives the same
    // final values. A resolved Config's tree keeps its strings' quotedness and
    // its objects' ignoresFallbacks (convert.ts).
    const selfTree = this._resObjRoot ?? treeFromValue(this.root)
    const fbTree = fallback._resObjRoot ?? treeFromValue(fallback.root)
    const merged = withFallbackTree(selfTree, fbTree)
    const hasPlaceholders = containsPlaceholders(merged)
    return new Config(partialRoot(merged), {
      resolved: !hasPlaceholders,
      parseBaseDir: this._parseBaseDir,
      originDescription: this._originDescription,
      resObjRoot: merged,
      resolveOpts: this._resolveOpts ?? fallback._resolveOpts,
    })
  }

  /**
   * Runs substitution resolution (phase 2) on the stored unresolved tree.
   * Idempotent: calling resolve() on an already-resolved Config returns an
   * equivalent resolved Config.
   *
   * opts.allowUnresolved (default false) — when true, leaves unresolved
   * non-optional placeholders in place rather than throwing.
   * opts.useSystemEnvironment (default true) — when false, env var lookups
   * are suppressed (hermetic resolution).
   *
   * E12 decision 3.
   *
   * @throws {@link ResolveError} on an unresolvable or circular substitution
   *   (a cycle aborts even under `allowUnresolved`), or a
   *   {@link ResolutionLimitError} past a limit after a cycle break.
   * @throws {@link NotResolvedError} under `allowUnresolved`, when a lookup
   *   reaches a value kept unresolved that may still hold or hide its key
   *   (xx.hocon resolution-model §8.2, J7). It aborts the resolve; no optional
   *   substitution catches it.
   */
  resolve(opts: import('./parse.js').ResolveOptions = {}): Config {
    if (this._resolved) {
      // Idempotent: already resolved — return fresh equivalent Config (its
      // getters read as before).
      return new Config(this.root, {
        resolved: true,
        parseBaseDir: this._parseBaseDir,
        originDescription: this._originDescription,
        kept: this._kept,
        shape: this._shape,
      })
    }
    const tree = this._resObjRoot
    if (!tree) {
      // No ResObj stored (legacy path) — treat as resolved.
      return new Config(this.root, { resolved: true })
    }

    const resolveOpts: InternalResolveOptions = {
      ...(this._resolveOpts ?? { env: {}, baseDir: undefined, readFileSync: () => { throw new Error('no files') } }),
      allowUnresolved: opts.allowUnresolved ?? false,
      useSystemEnvironment: opts.useSystemEnvironment ?? true,
      originDescription: this._originDescription,
    }

    const resolved = guardResolve(() => resolveTree(tree, resolveOpts), this._originDescription)

    // Under allowUnresolved the result may still hold placeholders. Strip them
    // out so getters throw NotResolvedError for those paths; the result with
    // placeholders is what the unresolved checks read.
    if (opts.allowUnresolved) {
      const { stripped, hadPlaceholders } = stripPlaceholders(resolved)
      return new Config(stripped, {
        resolved: !hadPlaceholders,
        parseBaseDir: this._parseBaseDir,
        originDescription: this._originDescription,
        resObjRoot: hadPlaceholders ? tree : undefined,
        pending: hadPlaceholders ? resolved : undefined,
        resolveOpts: hadPlaceholders ? resolveOpts : undefined,
        kept: true,
      })
    }

    return new Config(resolved, {
      resolved: true,
      parseBaseDir: this._parseBaseDir,
      originDescription: this._originDescription,
    })
  }

  /**
   * Resolves receiver substitutions using source as lookup context.
   * Source's keys are NOT merged into the result — differs from
   * `this.withFallback(source).resolve()` which includes source keys.
   *
   * Precondition (E12 decision 10): source must be resolved. If
   * source.isResolved() is false, throws NotResolvedError.
   *
   * On an already-resolved receiver, resolveWith is a no-op (returns an
   * equivalent resolved Config, source keys not included).
   *
   * E12 decisions 9, 10.
   *
   * @throws The errors of {@link resolve}, and {@link NotResolvedError} when
   *   `source` is not resolved.
   */
  resolveWith(source: Config, opts: import('./parse.js').ResolveOptions = {}): Config {
    if (!source.isResolved()) {
      throw new NotResolvedError('source')
    }
    if (this._resolved) {
      // Idempotent: already resolved — source keys not included.
      return new Config(this.root, {
        resolved: true,
        parseBaseDir: this._parseBaseDir,
        originDescription: this._originDescription,
        kept: this._kept,
        shape: this._shape,
      })
    }

    // An unresolved Config always holds its tree.
    const receiverTree = this._resObjRoot!
    const srcTree = treeFromValue(source.root)

    const resolveOpts: InternalResolveOptions = {
      ...(this._resolveOpts ?? { env: {}, baseDir: undefined, readFileSync: () => { throw new Error('no files') } }),
      allowUnresolved: opts.allowUnresolved ?? false,
      useSystemEnvironment: opts.useSystemEnvironment ?? true,
      originDescription: this._originDescription,
    }

    const resolved = guardResolve(() => resolveWithTree(receiverTree, srcTree, resolveOpts), this._originDescription)

    // Filter: keep only paths that exist in the receiver's shape (E12
    // decision 9), built from the receiver's tree: this.root omits
    // placeholder keys, which would wrongly filter them out even after the
    // source resolved them.
    const shape = treeKeyShape(receiverTree)
    const filtered = filterByReceiverShape(resolved, shape)

    // Under allowUnresolved, strip what is still unresolved (as resolve() does).
    if (opts.allowUnresolved) {
      const { stripped, hadPlaceholders } = stripPlaceholders(filtered)
      return new Config(stripped, {
        resolved: !hadPlaceholders,
        parseBaseDir: this._parseBaseDir,
        originDescription: this._originDescription,
        resObjRoot: hadPlaceholders ? receiverTree : undefined,
        pending: hadPlaceholders ? filtered : undefined,
        resolveOpts: hadPlaceholders ? resolveOpts : undefined,
        kept: true,
        shape,
      })
    }

    return new Config(filtered, {
      resolved: true,
      parseBaseDir: this._parseBaseDir,
      originDescription: this._originDescription,
    })
  }

  /**
   * The whole config as plain JS data: objects, arrays, strings, numbers,
   * booleans and `null`.
   *
   * Keys are reproduced exactly as the config carries them, `__proto__`,
   * `constructor` and `prototype` included: each is defined as an **own data
   * property**, so the returned object's prototype is always
   * `Object.prototype`, and this call writes nothing to the global one.
   *
   * ### Passing the result to other code
   *
   * A config file — especially a `.properties` file or an env namespace you
   * merged in — can therefore hand you an own `__proto__` key, and what happens
   * next depends entirely on how the consumer copies it:
   *
   * ```ts
   * const data = cfg.toObject()
   * { ...data }                  // safe — own properties are copied as data
   * structuredClone(data)        // safe
   * Object.assign({}, data)      // NOT safe — [[Set]] on the {} target hits
   *                              // Object.prototype's __proto__ setter: the key
   *                              // vanishes and config data becomes the result's
   *                              // prototype
   * deepMerge({}, data)          // NOT safe — a naive recursive merge reads
   *                              // target['__proto__'], gets Object.prototype,
   *                              // and writes to it: global pollution
   * for (const k in data) …      // prefer Object.entries / Object.keys
   * ```
   *
   * Those two hazards come from the **destination** object's prototype, so no
   * option here can disarm them — copy with spread or `structuredClone` instead.
   *
   * What `{ nullPrototype: true }` does give you is a result that inherits
   * nothing: every object comes back with a `null` prototype, so reading
   * `x.__proto__`, `x.constructor` or `x.toString` yields config data or
   * `undefined` rather than something from `Object.prototype`, and code that
   * merges *into* this object cannot climb out of it. Keys are all still
   * present. The trade-off is the usual one for prototype-less objects: not
   * `instanceof Object`, and no `hasOwnProperty` of their own.
   *
   * Numbers follow the JS number model, so an integer wider than 2^53 rounds
   * here even when the config holds it exactly — read those with
   * {@link Config.getString} instead.
   */
  toObject(opts?: { nullPrototype?: boolean }): unknown {
    return hoconToJs(this.root, opts?.nullPrototype === true)
  }

  /**
   * Renders this resolved Config as HOCON text (E18; lockstep with go.hocon's
   * `Config.RenderHOCON`, v1.11.0).
   *
   * The output round-trips: parsing it back yields the same value tree. That
   * is the correctness contract, not byte-for-byte formatting — a scalar is
   * quoted whenever leaving it bare would re-parse as a different type (a
   * string `"8080"` becomes `"8080"`, not `8080`), and left bare only when it
   * provably cannot.
   *
   * The Config must be resolved and hold only data (objects, arrays, string /
   * number / boolean / null scalars) — exactly what {@link fromMap} and the
   * format adapters produce. An unresolved placeholder throws
   * {@link ConfigError}; substitutions have no textual round trip through a
   * value tree.
   *
   * The root object's fields are emitted without enclosing braces, nested
   * objects as `key { … }`, arrays as newline-separated `[ … ]`, indented two
   * spaces. Source comments are not represented — a value tree does not carry
   * them.
   */
  renderHocon(): string {
    if (!this._resolved) {
      // Placeholder fields are omitted from the partial root, so the walk
      // below could not see them — gate on the resolved flag instead (same
      // whole-config granularity as isResolved, E12 decision 11).
      throw new ConfigError(
        'renderHocon: unrenderable unresolved substitution (config must be resolved data)',
        '',
      )
    }
    return renderHoconFromRoot(this.root)
  }

  /**
   * @internal Test-only: renders this resolved Config's value tree as canonical
   * JSON (sorted keys, no whitespace). Used by Layer-2 fixture tests to compare
   * against Lightbend ground truth. NOT part of the public API.
   *
   * Throws if the Config is unresolved (contains placeholders).
   */
  _renderJSONForTest(): string {
    return renderHoconAsJSON(this.root)
  }

  private lookupNode(path: string): HoconValue | undefined {
    const segments = splitConfigPath(path)
    let current: HoconValue = this.root
    for (const seg of segments) {
      if (current.kind !== 'object') return undefined
      const next = current.fields.get(seg)
      if (next === undefined) return this._keptScalar(segments)
      current = next
    }
    return current
  }

  /**
   * The getter probe (E12 decision 12) on a result resolved under
   * allowUnresolved, or undefined on any other Config. A path that a
   * resolveWith receiver does not have is missing.
   */
  private _probe(segments: readonly string[]): ReturnType<typeof probe> | undefined {
    if (!this._kept) return undefined
    if (this._shape !== undefined && !inShape(this._shape, segments)) return { missing: true }
    return probe(this._pending ?? this.root, segments)
  }

  /** A scalar that only the probe reads (through a kept stack's top object), for has / get / getValue. */
  private _keptScalar(segments: readonly string[]): HoconValue | undefined {
    const r = this._probe(segments)
    return r !== undefined && 'value' in r ? r.value : undefined
  }

  /** The pending view: the values as they stand now, each unresolved one a placeholder. */
  private get _pending(): (HoconValue & { kind: 'object' }) | undefined {
    if (this._pendingView === undefined && this._resObjRoot !== undefined) {
      this._pendingView = pendingView(this._resObjRoot)
    }
    return this._pendingView
  }

  /** Whether `path` names a field in the unresolved tree (a placeholder included). */
  private _unresolvedTreeHas(path: string): boolean {
    let cur: unknown = this._pending
    for (const seg of splitConfigPath(path)) {
      const o = cur as HoconValue | undefined
      if (o === undefined || valIsPlaceholder(o) || o.kind !== 'object') return false
      const val = o.fields.get(seg)
      if (val === undefined) return false
      cur = val
    }
    return true
  }

  /**
   * _subtreeHasPlaceholders — whether `path` (or an ancestor on the way to it)
   * is unresolved, in the pending view. Used by the getters to tell an
   * unresolved path (NotResolvedError) from an absent one, and to detect
   * unresolved values inside an object or array subtree that the partial root
   * shows with those fields omitted.
   */
  private _subtreeHasPlaceholders(path: string): boolean {
    const tree = this._pending
    if (!tree) return false
    // After resolveWith, a path the receiver does not have is missing, not unresolved.
    if (this._shape !== undefined && !inShape(this._shape, splitConfigPath(path))) return false
    let cur: unknown = tree
    for (const seg of splitConfigPath(path)) {
      const o = cur as HoconValue
      if (valIsPlaceholder(o) || o.kind !== 'object') {
        // A placeholder (or an array holding one) where an object should be:
        // the path below it is unresolved, not absent.
        return valContainsPlaceholders(o)
      }
      const val = o.fields.get(seg)
      if (val === undefined) return false
      cur = val
    }
    return valContainsPlaceholders(cur)
  }

  private requireScalar(path: string): { raw: string; valueType: ScalarValueType } {
    const r = this._kept ? this._probe(splitConfigPath(path)) : undefined
    if (r !== undefined) {
      // E12 decision 12 on a result resolved under allowUnresolved: the type first.
      if ('value' in r) return r.value
      if ('missing' in r) throw new ConfigError(`path not found: ${path}`, path)
      if (r.error === 'NotResolved') throw new NotResolvedError(path)
      throw new ConfigError(`expected scalar at ${path}: an object, a list, or below a scalar or a list`, path)
    }
    const v = this.lookupNode(path)
    if (v === undefined) {
      // Distinguish placeholder paths (NotResolvedError) from truly-missing
      // paths (ConfigError) — even on unresolved configs, a path absent from
      // _resObjRoot is genuinely not present.
      if (!this._resolved && this._subtreeHasPlaceholders(path)) {
        throw new NotResolvedError(path)
      }
      throw new ConfigError(`path not found: ${path}`, path)
    }
    if (v.kind !== 'scalar') throw new ConfigError(`expected scalar at ${path}, got ${v.kind}`, path)
    return v
  }
}

function splitConfigPath(path: string): string[] {
  const segments: string[] = []
  let i = 0
  while (i < path.length) {
    if (path[i] === '"') {
      i++
      let segment = ''
      let closed = false
      while (i < path.length) {
        const ch = path[i]
        if (ch === '\\' && i + 1 < path.length) {
          const next = path[i + 1]
          segment += next
          i += 2
          continue
        }
        if (ch === '"') {
          closed = true
          i++
          break
        }
        segment += ch
        i++
      }
      if (!closed) throw new ConfigError(`unterminated quoted path segment: ${path}`, path)
      segments.push(segment)
      if (i < path.length && path[i] === '.') i++
    } else {
      const dot = path.indexOf('.', i)
      if (dot === -1) {
        segments.push(path.slice(i))
        break
      }
      segments.push(path.slice(i, dot))
      i = dot + 1
    }
  }
  return segments
}

function scalarToJs(raw: string, valueType: ScalarValueType): unknown {
  switch (valueType) {
    case 'null': return null
    case 'boolean': return raw === 'true'
    case 'number': return Number(raw)
    case 'string': return raw
  }
}

function hoconToJs(v: HoconValue, nullPrototype = false): unknown {
  // Iterative (an explicit stack, children first): a value built by
  // substitutions can nest deeper than the engine's stack, which the resolver
  // no longer bounds.
  type Container = Exclude<HoconValue, { kind: 'scalar' }>
  const done: unknown[] = []
  const todo: Array<HoconValue | { readonly finish: Container }> = [v]
  while (todo.length > 0) {
    const x = todo.pop()!
    if ('finish' in x) {
      // Its children are the last values done, in order.
      const c = x.finish
      const n = c.kind === 'array' ? c.items.length : c.fields.size
      const kids = done.splice(done.length - n, n)
      done.push(c.kind === 'array' ? kids : buildObject(c, kids, nullPrototype))
      continue
    }
    if (x.kind === 'scalar') {
      done.push(scalarToJs(x.raw, x.valueType))
      continue
    }
    todo.push({ finish: x })
    const children = x.kind === 'array' ? x.items : [...x.fields.values()]
    for (let i = children.length - 1; i >= 0; i--) todo.push(children[i]!)
  }
  return done[0]
}

function buildObject(o: Extract<HoconValue, { kind: 'object' }>, values: unknown[], nullPrototype: boolean): unknown {
  // Copy with CreateDataProperty semantics (Object.fromEntries), never
  // [[Set]]: Object.assign / plain assignment on a {} target would route a
  // key literally named "__proto__" through the Object.prototype.__proto__
  // setter — the key would vanish from the result and config data would
  // choose the result's prototype. fromEntries defines every key as an own
  // data property on a normal Object.prototype-backed object.
  const keys = [...o.fields.keys()]
  const entries = keys.map((k, i) => [k, values[i]] as const)
  if (nullPrototype) {
    // Opt-in hardening for handing the result to code that might copy it
    // with Object.assign or a naive deep merge: with no prototype there is
    // no __proto__ setter for those to trigger, so an own __proto__ key
    // stays inert data.
    const obj = Object.create(null) as Record<string, unknown>
    for (const [k, val] of entries) Object.defineProperty(obj, k, {
      value: val, writable: true, enumerable: true, configurable: true,
    })
    return obj
  }
  return Object.fromEntries(entries)
}

/** Whether `v` is an unresolved value of the pending view. */
function valIsPlaceholder(v: unknown): boolean {
  return v instanceof Placeholder
}

/**
 * Run a resolve, turning stack exhaustion on a document nested too deeply
 * for the engine into a ResolveError (see internal/depth).
 */
function guardResolve<T>(fn: () => T, origin: string | undefined): T {
  return guardStackDepth(fn, (msg) => new ResolveError(origin ? `${origin}: ${msg}` : msg, '', 0, 0))
}

/**
 * filterByReceiverShape — recursively keeps only paths from `resolved` that
 * exist in `receiverShape`. This prevents source keys from leaking into the
 * resolveWith result. Must be recursive — top-level-only filtering leaks
 * nested source keys under shared top-level keys (C3 multi-reviewer
 * convergence lesson). E12 decision 9.
 */
/** Whether `segs` stays inside a receiver's key shape (below a non-object leaf, anything goes). */
function inShape(shape: HoconValue & { kind: 'object' }, segs: readonly string[]): boolean {
  let cur: HoconValue = shape
  for (const seg of segs) {
    if (cur.kind !== 'object') return true
    const next = cur.fields.get(seg)
    if (next === undefined) return false
    cur = next
  }
  return true
}

function filterByReceiverShape(
  resolved: HoconValue & { kind: 'object' },
  receiverShape: HoconValue & { kind: 'object' },
): HoconValue & { kind: 'object' } {
  // Iterative (postOrder): a deep resolved value must not nest the stack.
  type Obj = HoconValue & { kind: 'object' }
  type Pair = readonly [Obj, Obj]
  const both = ([rv, sv]: readonly [HoconValue, HoconValue | undefined]): boolean =>
    sv !== undefined && rv.kind === 'object' && sv.kind === 'object'
  return postOrder<Pair, Obj>(
    [resolved, receiverShape],
    ([r, sh]) => {
      const kids: Pair[] = []
      for (const [k, rv] of r.fields) {
        const sv = sh.fields.get(k)
        if (both([rv, sv])) kids.push([rv as Obj, sv as Obj])
      }
      return kids
    },
    ([r, sh], kids) => {
      const fields = new Map<string, HoconValue>()
      let i = 0
      for (const [k, rv] of r.fields) {
        const sv = sh.fields.get(k)
        if (sv === undefined) continue
        fields.set(k, both([rv, sv]) ? kids[i++]! : rv)
      }
      return sameMarks(r, { kind: 'object', fields })
    },
  )
}

/**
 * renderHoconAsJSON — renders a resolved HoconValue tree as canonical JSON
 * (sorted-key objects, no whitespace). Used by _renderJSONForTest.
 */
function renderHoconAsJSON(root: HoconValue): string {
  // Iterative (postOrder): children are rendered first; an object's keys are sorted.
  return postOrder<HoconValue, string>(
    root,
    (v) => (v.kind === 'array' ? v.items : v.kind === 'object' ? [...v.fields.keys()].sort().map((k) => v.fields.get(k)!) : undefined),
    (v, kids) => {
      if (v.kind === 'array') return `[${kids.join(',')}]`
      if (v.kind === 'object') {
        const keys = [...v.fields.keys()].sort()
        return `{${keys.map((k, i) => `${JSON.stringify(k)}:${kids[i]}`).join(',')}}`
      }
      return renderJsonScalar(v)
    },
  )
}

function renderJsonScalar(v: HoconValue): string {
  switch (v.kind) {
    case 'scalar': {
      switch (v.valueType) {
        case 'null': return 'null'
        case 'boolean': return v.raw
        case 'number': {
          // Canonicalize leading zeros so the lexeme renders as a valid JSON
          // number matching Lightbend/rs.hocon ("023"->23, "-08.5"->-8.5);
          // xx.hocon#50. Fill in the digit JSON needs around a bare dot, as
          // Lightbend reads these as numbers (`1.`->1.0, `-1.`->-1.0,
          // `1.e5`->1.0e5; xx.hocon us60-us62, go#208). Render-only:
          // getString/concat still see the verbatim lexeme (S10.11). Quoting
          // what is still not a JSON number is defensive: the parser's number
          // lexemes all complete to one.
          const norm = completeJsonNumber(normalizeLeadingZeroNumber(v.raw))
          return JSON_NUMBER_RE.test(norm) ? norm : JSON.stringify(v.raw)
        }
        case 'string': return JSON.stringify(v.raw)
      }
      break
    }
  }
  // Should never reach here for valid HoconValue.
  throw new Error(`renderHoconAsJSON: unsupported value kind (unresolved placeholder?)`)
}

/** RFC 8259 JSON number grammar — gates the numeric render fast-path so a
 * lexeme is only emitted unquoted when it is a valid JSON number. */
const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/

/**
 * normalizeLeadingZeroNumber — strips redundant leading zeros from the integer
 * part of a numeric lexeme so it renders as a valid JSON number (xx.hocon#50):
 * "023"->"23", "-08.53"->"-8.53", "007"->"7", while "0", "0.5", "1.0" are
 * unchanged. The fractional/exponent tail is left verbatim — this only removes
 * the leading-zero divergence that produced invalid JSON, scoped to the render
 * path (the source lexeme is still preserved for S10.11 string coercion).
 */
function normalizeLeadingZeroNumber(raw: string): string {
  return raw.replace(/^([+-]?)0+(\d)/, '$1$2')
}

/** Adds the digit JSON requires next to a bare decimal point: `1.`→`1.0`, `-1.`→`-1.0`, `1.e5`→`1.0e5`. */
function completeJsonNumber(raw: string): string {
  return raw.replace(/^([+-]?)\./, '$10.').replace(/\.(?=[eE]|$)/, '.0')
}
