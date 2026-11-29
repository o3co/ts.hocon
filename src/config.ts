import { coerceBoolean, coerceNumber, readBytes, readDuration, readPeriod } from './coerce.js'
import type { ByteUnit, DurationUnit, Period } from './coerce.js'
import { ConfigError, NotResolvedError } from './errors.js'
import {
  buildPartialHoconFromResObj,
  containsPlaceholders,
  hoconValueToResObj,
  resolveTree,
  valContainsPlaceholders,
} from './internal/resolver/resolver.js'
import { isConcat, isResObj, isSubst, mergeUnresolved } from './internal/resolver/types.js'
import { checkValueSize } from './internal/resolver/value-size.js'
import type { ResObj, ResolveOptions as InternalResolveOptions } from './internal/resolver/types.js'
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
  /** @internal ResObj tree for deferred-resolution path. Set when resolved=false. */
  readonly _resObjRoot: ResObj | undefined
  /**
   * @internal What is still unresolved after a partial resolve
   * (`allowUnresolved: true`), with resolved values in place. The unresolved
   * checks read this; `_resObjRoot` keeps the original tree for the next
   * resolve. Unset when the two are the same (a deferred parse).
   */
  private readonly _pendingRoot: ResObj | undefined
  /** @internal ResolveOptions stored for the resolve() call. */
  private readonly _resolveOpts: InternalResolveOptions | undefined

  constructor(
    private readonly root: HoconValue & { kind: 'object' },
    opts?: {
      resolved?: boolean
      parseBaseDir?: string
      originDescription?: string
      resObjRoot?: ResObj
      pendingRoot?: ResObj
      resolveOpts?: InternalResolveOptions
    }
  ) {
    this._resolved = opts?.resolved ?? true
    this._parseBaseDir = opts?.parseBaseDir
    this._originDescription = opts?.originDescription
    this._resObjRoot = opts?.resObjRoot
    this._pendingRoot = opts?.pendingRoot
    this._resolveOpts = opts?.resolveOpts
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
    tree: ResObj,
    opts: {
      parseBaseDir?: string
      originDescription?: string
      resolved: boolean
      resolveOpts: InternalResolveOptions
    }
  ): Config {
    const partialRoot = buildPartialHoconFromResObj(tree)
    return new Config(partialRoot, {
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

    const selfTree = this._resObjRoot ?? hoconValueToResObj(this.root)
    const fbTree = fallback._resObjRoot ?? hoconValueToResObj(fallback.root)
    const merged = mergeUnresolved(selfTree, fbTree)
    const hasPlaceholders = containsPlaceholders(merged)
    const partialRoot = buildPartialHoconFromResObj(merged)
    return new Config(partialRoot, {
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
   */
  resolve(opts: import('./parse.js').ResolveOptions = {}): Config {
    if (this._resolved) {
      // Idempotent: already resolved — return fresh equivalent Config.
      return new Config(this.root, {
        resolved: true,
        parseBaseDir: this._parseBaseDir,
        originDescription: this._originDescription,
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

    const resolved = resolveTree(tree, resolveOpts)
    if (resolved.kind !== 'object') throw new Error('resolve: expected object root')

    // If allowUnresolved=true, some fields may still be SubstPlaceholders
    // (returned as HoconValue by the resolver via `s as unknown as HoconValue`,
    // or as concat-placeholder-in-place when resolveConcat returns the placeholder).
    // Strip them out so getters throw NotResolvedError for those paths.
    // Use stripped.hadPlaceholders (not containsPlaceholders(tree)) — the original tree
    // always has placeholders for any input with substitutions, but the resolved output
    // may have none (all substitutions resolved successfully). hadPlaceholders from the
    // strip result correctly reflects whether unresolved placeholders remain.
    if (opts.allowUnresolved) {
      const { stripped, hadPlaceholders } = stripPlaceholderFields(resolved)
      checkValueSize(stripped, this._originDescription)
      return new Config(stripped, {
        resolved: !hadPlaceholders,
        parseBaseDir: this._parseBaseDir,
        originDescription: this._originDescription,
        resObjRoot: hadPlaceholders ? tree : undefined,
        pendingRoot: hadPlaceholders ? hoconValueToResObj(resolved) : undefined,
        resolveOpts: hadPlaceholders ? resolveOpts : undefined,
      })
    }

    checkValueSize(resolved, this._originDescription)
    return new Config(resolved as HoconValue & { kind: 'object' }, {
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
      })
    }

    const receiverTree = this._resObjRoot ?? hoconValueToResObj(this.root)
    const srcTree = hoconValueToResObj(source.root)
    const merged = mergeUnresolved(receiverTree, srcTree)

    const resolveOpts: InternalResolveOptions = {
      ...(this._resolveOpts ?? { env: {}, baseDir: undefined, readFileSync: () => { throw new Error('no files') } }),
      allowUnresolved: opts.allowUnresolved ?? false,
      useSystemEnvironment: opts.useSystemEnvironment ?? true,
      originDescription: this._originDescription,
    }

    const resolved = resolveTree(merged, resolveOpts)
    if (resolved.kind !== 'object') throw new Error('resolveWith: expected object root')

    // Filter: keep only paths that exist in the receiver's original shape.
    // Use receiverTree (the ResObj with placeholder keys included) to build
    // the shape — this.root omits placeholder keys, which would wrongly filter
    // them out even after they've been resolved by source.
    const receiverShapeForFilter = resObjToKeyShape(receiverTree)
    const filtered = filterByReceiverShape(resolved, receiverShapeForFilter)

    // If allowUnresolved=true, some fields may still be SubstPlaceholders.
    // Strip them and track resolution status (same pattern as resolve()).
    if (opts.allowUnresolved) {
      const { stripped, hadPlaceholders } = stripPlaceholderFields(filtered)
      checkValueSize(stripped, this._originDescription)
      return new Config(stripped, {
        resolved: !hadPlaceholders,
        parseBaseDir: this._parseBaseDir,
        originDescription: this._originDescription,
        resObjRoot: hadPlaceholders ? receiverTree : undefined,
        pendingRoot: hadPlaceholders ? hoconValueToResObj(filtered) : undefined,
        resolveOpts: hadPlaceholders ? resolveOpts : undefined,
      })
    }

    checkValueSize(filtered, this._originDescription)
    return new Config(filtered as HoconValue & { kind: 'object' }, {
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
      if (next === undefined) return undefined
      current = next
    }
    return current
  }

  /** Whether `path` names a field in the unresolved tree (a placeholder included). */
  private _unresolvedTreeHas(path: string): boolean {
    let cur: ResObj | undefined = this._pendingRoot ?? this._resObjRoot
    const segments = splitConfigPath(path)
    for (let i = 0; cur !== undefined && i < segments.length; i++) {
      const val = cur.fields.get(segments[i]!)
      if (val === undefined) return false
      if (i === segments.length - 1) return true
      cur = isResObj(val) ? val : undefined
    }
    return false
  }

  /**
   * _subtreeHasPlaceholders — walk the unresolved tree (`_pendingRoot` after a
   * partial resolve, else `_resObjRoot`) to the given path and return true if
   * the subtree there contains any unresolved placeholder.
   * Used by getConfig / getList (T2) to detect transitive unresolved placeholders
   * in object / array subtrees that would otherwise appear to be "resolved" in the
   * partial HoconValue root (because individual leaf fields are omitted rather than
   * the whole subtree when their value is a direct placeholder scalar, but object
   * sub-containers are retained in the partial root with the placeholder-keyed
   * fields omitted from them — so the object appears "present but empty-ish").
   */
  private _subtreeHasPlaceholders(path: string): boolean {
    const tree = this._pendingRoot ?? this._resObjRoot
    if (!tree) return false
    const segments = splitConfigPath(path)
    let cur: ResObj = tree
    for (const seg of segments) {
      const val = cur.fields.get(seg)
      if (val === undefined) return false
      if (isResObj(val)) {
        cur = val
      } else {
        // Leaf value at this path — placeholder directly, or a HoconValue
        // (e.g. array) whose contents include placeholders.
        return valContainsPlaceholders(val)
      }
    }
    // cur is now the ResObj at the given path — check for any placeholders in it
    return containsPlaceholders(cur)
  }

  private requireScalar(path: string): { raw: string; valueType: ScalarValueType } {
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

/**
 * Converts a value to plain JS. The first levels recurse, as they always did;
 * a value nested deeper than that is converted by an explicit stack, so it
 * converts like any other instead of throwing a RangeError once the engine's
 * stack runs out (about 2,000 levels; ts.hocon#250).
 */
function hoconToJs(v: HoconValue, nullPrototype = false, depth = 0): unknown {
  switch (v.kind) {
    case 'scalar': return scalarToJs(v.raw, v.valueType)
    case 'array':
      if (depth >= RECURSIVE_TO_JS_DEPTH) return deepHoconToJs(v, nullPrototype)
      return v.items.map(item => hoconToJs(item, nullPrototype, depth + 1))
    case 'object':
      if (depth >= RECURSIVE_TO_JS_DEPTH) return deepHoconToJs(v, nullPrototype)
      return entriesToJs(Array.from(v.fields, ([k, val]) => [k, hoconToJs(val, nullPrototype, depth + 1)] as const), nullPrototype)
  }
}

/**
 * How deep hoconToJs recurses before it hands a subtree to deepHoconToJs:
 * shallow enough for any stack, deep enough that ordinary values never leave
 * the recursive path (which is the faster one for many small containers).
 */
const RECURSIVE_TO_JS_DEPTH = 64

/**
 * A container deepHoconToJs is converting: its children, the converted ones
 * (a hole in a sparse array stays a hole), the next index, where the result
 * goes in its parent, and the parent's frame. The frames link to their
 * parents instead of sitting in an array, whose push would reach a setter
 * inherited from Array.prototype.
 */
type ToJsFrame = {
  v: HoconValue
  kids: ReadonlyArray<HoconValue | undefined>
  keys: string[] | undefined
  out: unknown[]
  i: number
  at: number
  up: ToJsFrame | undefined
}

/** hoconToJs for a list or object, with an explicit stack instead of recursion. */
function deepHoconToJs(root: HoconValue & { kind: 'array' | 'object' }, nullPrototype: boolean): unknown {
  // The containers being converted, root to top: a value that holds itself
  // (only a hand-built Config can) would otherwise never finish.
  const onPath = new Set<HoconValue>([root])
  // The buffers are made with map(), as hoconToJs makes a list: an own data
  // property at every index the source has (so assigning into one never
  // reaches a setter inherited from Array.prototype) and a hole where it
  // has one.
  const open = (v: HoconValue, at: number, up: ToJsFrame | undefined): ToJsFrame => {
    if (v.kind === 'array') return { v, kids: v.items, keys: undefined, out: v.items.map(() => undefined), i: 0, at, up }
    const fields = (v as HoconValue & { kind: 'object' }).fields
    const keys = Array.from(fields.keys())
    return { v, kids: Array.from(fields.values()), keys, out: keys.map(() => undefined), i: 0, at, up }
  }
  let f = open(root, -1, undefined)
  for (;;) {
    if (f.i < f.kids.length) {
      const at = f.i++
      if (!(at in f.kids)) continue // a hole in a sparse array
      const child = f.kids[at]!
      if (child.kind === 'scalar') f.out[at] = scalarToJs(child.raw, child.valueType)
      else if (child.kind === 'array' || child.kind === 'object') {
        if (onPath.has(child)) throw new ConfigError('toObject: the value contains a cycle', '')
        onPath.add(child)
        f = open(child, at, f)
      } else f.out[at] = undefined // not a value, as in hoconToJs
      continue
    }
    const value = f.keys === undefined
      ? f.out
      : entriesToJs(f.keys.map((k, i) => [k, f.out[i]] as const), nullPrototype)
    onPath.delete(f.v)
    if (f.up === undefined) return value
    f.up.out[f.at] = value
    f = f.up
  }
}

function entriesToJs(entries: ReadonlyArray<readonly [string, unknown]>, nullPrototype: boolean): unknown {
  // Copy with CreateDataProperty semantics (Object.fromEntries), never
  // [[Set]]: Object.assign / plain assignment on a {} target would route a
  // key literally named "__proto__" through the Object.prototype.__proto__
  // setter — the key would vanish from the result and config data would
  // choose the result's prototype. fromEntries defines every key as an own
  // data property on a normal Object.prototype-backed object.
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

/**
 * resObjToKeyShape — converts a ResObj to a HoconValue-shaped object that
 * includes ALL keys (even placeholder-valued ones) as synthetic scalars.
 * Used by resolveWith to build the receiver's key shape for filtering —
 * this.root omits placeholder keys, but we want to include them in the
 * filter so that resolved values for those keys appear in the result.
 */
function resObjToKeyShape(tree: ResObj): HoconValue & { kind: 'object' } {
  const fields = new Map<string, HoconValue>()
  for (const [k, v] of tree.fields) {
    if (isSubst(v) || isConcat(v)) {
      // Placeholder: represent as a synthetic scalar so the key is present in the shape.
      fields.set(k, { kind: 'scalar', raw: '', valueType: 'null' })
    } else if (isResObj(v)) {
      fields.set(k, resObjToKeyShape(v))
    } else {
      fields.set(k, v as HoconValue)
    }
  }
  return { kind: 'object', fields }
}

/**
 * stripPlaceholderFields — removes fields that are SubstPlaceholders masquerading
 * as HoconValues (the resolver returns `s as unknown as HoconValue` when
 * allowUnresolved=true). Returns the cleaned object and whether any were stripped.
 */
function stripPlaceholderFields(
  v: HoconValue & { kind: 'object' },
  seen: Map<HoconValue, boolean> = new Map(),
): { stripped: HoconValue & { kind: 'object' }; hadPlaceholders: boolean } {
  const fields = new Map<string, HoconValue>()
  let hadPlaceholders = false
  for (const [k, val] of v.fields) {
    // SubstPlaceholders are tagged with _kind; HoconValues have `kind`.
    if ((val as { _kind?: string })._kind === 'subst-placeholder' ||
        (val as { _kind?: string })._kind === 'concat-placeholder') {
      hadPlaceholders = true
      // Omit the field — getter will throw NotResolvedError.
    } else if (val.kind === 'object') {
      const inner = stripPlaceholderFields(val, seen)
      if (inner.hadPlaceholders) hadPlaceholders = true
      fields.set(k, inner.stripped)
    } else if (val.kind === 'array' && valContainsPlaceholders(val, seen)) {
      // A placeholder anywhere in an array (nested arrays and objects too):
      // omit the field, as a deferred parse does, so getList throws
      // NotResolvedError instead of reading the placeholder as null.
      hadPlaceholders = true
    } else {
      fields.set(k, val)
    }
  }
  return { stripped: { kind: 'object', fields }, hadPlaceholders }
}

/**
 * filterByReceiverShape — recursively keeps only paths from `resolved` that
 * exist in `receiverShape`. This prevents source keys from leaking into the
 * resolveWith result. Must be recursive — top-level-only filtering leaks
 * nested source keys under shared top-level keys (C3 multi-reviewer
 * convergence lesson). E12 decision 9.
 */
function filterByReceiverShape(
  resolved: HoconValue & { kind: 'object' },
  receiverShape: HoconValue & { kind: 'object' },
): HoconValue & { kind: 'object' } {
  const fields = new Map<string, HoconValue>()
  for (const [k, rv] of resolved.fields) {
    if (!receiverShape.fields.has(k)) continue
    const receiverVal = receiverShape.fields.get(k)!
    if (rv.kind === 'object' && receiverVal.kind === 'object') {
      fields.set(k, filterByReceiverShape(rv, receiverVal))
    } else {
      fields.set(k, rv)
    }
  }
  return { kind: 'object', fields }
}

/**
 * renderHoconAsJSON — renders a resolved HoconValue tree as canonical JSON
 * (sorted-key objects, no whitespace). Used by _renderJSONForTest.
 */
function renderHoconAsJSON(v: HoconValue): string {
  switch (v.kind) {
    case 'scalar': {
      switch (v.valueType) {
        case 'null': return 'null'
        case 'boolean': return v.raw
        case 'number': {
          // Canonicalize leading zeros so the lexeme renders as a valid JSON
          // number matching Lightbend/rs.hocon ("023"->23, "-08.5"->-8.5);
          // xx.hocon#50. Fill in the digit JSON needs around a bare dot, as
          // Lightbend reads these as numbers (`1.`->1.0, `-.5`->-0.5,
          // `1.e5`->1.0e5; xx.hocon us60-us63, go#208). Render-only:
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
    case 'array': {
      const items = v.items.map(renderHoconAsJSON)
      return `[${items.join(',')}]`
    }
    case 'object': {
      const keys = [...v.fields.keys()].sort()
      const pairs = keys.map(k => {
        const val = v.fields.get(k)!
        return `${JSON.stringify(k)}:${renderHoconAsJSON(val)}`
      })
      return `{${pairs.join(',')}}`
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

/** Adds the digit JSON requires next to a bare decimal point: `1.`→`1.0`, `-.5`→`-0.5`, `1.e5`→`1.0e5`. */
function completeJsonNumber(raw: string): string {
  return raw.replace(/^([+-]?)\./, '$10.').replace(/\.(?=[eE]|$)/, '.0')
}
