// Namespace imports, not named ones: a browser bundle replaces Node built-ins
// with stub modules that may have no named exports (Vite 7's browser-external
// fails the build on `import { createRequire }`), and these are only reached
// when a file or package is actually loaded.
import * as nodeModule from 'node:module'
import * as nodePath from 'node:path'
import * as nodeUrl from 'node:url'
import { PackageLookupError, ParseError, ResolveError } from '../../errors.js'
import type { HoconValue } from '../../value.js'
import type { AstNode } from '../parser/ast.js'
import { tokenize } from '../lexer/lexer.js'
import { parseTokens } from '../parser/parser.js'
import { propertiesToHoconValue } from '../properties/properties.js'
import { treeFromHocon } from './convert.js'
import { mergeIncluded } from './merge.js'
import type { IncludeRequest } from './structure-builder.js'
import type { PackageResolver, ResolveOptions } from './types.js'
import { isFileNotFoundError } from './utils.js'
import { Obj } from './values.js'

/**
 * The `require` used to resolve `include package(...)`, in whichever module
 * format this code was bundled into.
 *
 * Getting this wrong has now broken one format twice, in opposite directions,
 * so the rules are written down:
 *
 *  - **Probe the capability, never `typeof require`.** esbuild rewrites a bare
 *    `require` identifier in *ESM* output into a shim that is a `Proxy` over a
 *    function: `typeof` reports `"function"` while `.resolve` is `undefined`,
 *    so a `typeof` guard picks it and every package include fails with a
 *    misleading "module not found". Asking for `.resolve` directly is the only
 *    check that describes what this code actually needs.
 *  - **Never call `createRequire(import.meta.url)` unguarded.** The *CJS*
 *    build has no `import.meta`: tsup.config.ts defines `import.meta.url` as
 *    `undefined` there (a load-time shim from `__filename` broke browser
 *    bundles of the CJS output). `createRequire(undefined)` is an
 *    ERR_INVALID_ARG_VALUE, which is what shipped in 1.10.0, so the cwd anchor
 *    stays. In CJS the real `require` is the candidate that wins anyway.
 *  - **Stay lazy.** Resolution happens on first use, so no bundling artifact of
 *    these lines can crash `require()`/`import()` of an entrypoint.
 *
 * The anchor barely matters in practice: {@link defaultPackageResolver} always
 * passes an explicit `paths`, which is what actually decides resolution.
 *
 * `tools/smoke-entrypoints.mjs` exercises a real package include through both
 * built formats, because vitest runs against `src/`, where the bundler shapes
 * this comment is about do not exist.
 */
let _require: NodeRequire | undefined
function getRequire(): NodeRequire {
  if (_require === undefined) {
    _require = pickRequire(
      typeof require === 'function' ? require : undefined,
      (import.meta as { url?: string }).url,
    )
  }
  return _require
}

/**
 * Choose the require to use, given whatever the bundler left behind.
 *
 * @internal Exported for tests only. Both failure modes above live in bundled
 * artifacts, which vitest never sees, so the *decision* is unit-tested here with
 * the shapes the bundlers actually produce, and the built artifacts are covered
 * end-to-end by `tools/smoke-entrypoints.mjs`.
 */
export function pickRequire(candidate: unknown, metaUrl: string | undefined): NodeRequire {
  if (typeof (candidate as NodeRequire | undefined)?.resolve === 'function') {
    return candidate as NodeRequire
  }
  return nodeModule.createRequire(metaUrl ?? nodeUrl.pathToFileURL(nodePath.join(process.cwd(), 'noop.js')))
}

/**
 * Detect Yarn Berry PnP store paths. PnP resolves to ZIP-internal paths that
 * cannot be read by fs.readFileSync after resolution.
 */
function isPnpPath(p: string): boolean {
  return p.includes('.yarn/cache') || p.includes('.pnp.cjs') || p.includes('.pnp.loader')
}

/**
 * S14b.1 (HOCON.md L993-994): an included file must contain an object, not an
 * array. The document itself is valid HOCON syntax (S3.5, L989-991) — the
 * rejection is a type constraint at include-load time, naming the included
 * source, matching Lightbend's forceParsedToObject on the include path.
 */
function assertObjectRootedInclude(ast: AstNode, sourcePath: string): void {
  if (ast.kind === 'array') {
    throw new ResolveError(
      `included file has array at file root — an included file must contain an object, not an array (HOCON.md L993-994): ${sourcePath}`,
      sourcePath,
      ast.pos.line,
      ast.pos.col,
    )
  }
}

/**
 * Validate the file argument of `package("id", "file")` per E11 decision 6.
 * Runs on the post-HOCON-unescape string value.
 * Throws `ParseError` on violation (structural constraint, not a resolution failure).
 */
function validatePackageFile(file: string, identifier: string): void {
  if (file.length === 0) {
    throw new ParseError(`include package("${identifier}", ...): file argument must be non-empty`, 0, 0)
  }
  if (file.includes('\\')) {
    throw new ParseError(
      `include package("${identifier}", "${file}"): backslash not allowed in file argument (use forward slash)`,
      0, 0,
    )
  }
  if (file.startsWith('/')) {
    throw new ParseError(
      `include package("${identifier}", "${file}"): absolute path not allowed in file argument`,
      0, 0,
    )
  }
  if (/(?:^|\/)\.\.?(?:\/|$)/u.test(file)) {
    throw new ParseError(
      `include package("${identifier}", "${file}"): path traversal (. or ..) not allowed in file argument`,
      0, 0,
    )
  }
  if (file.includes('//')) {
    throw new ParseError(
      `include package("${identifier}", "${file}"): consecutive slashes not allowed in file argument`,
      0, 0,
    )
  }
}

/**
 * Validate the identifier argument of `package("id", "file")` per E11 decision 1.
 * Throws `ParseError` on violation.
 */
function validatePackageIdentifier(identifier: string): void {
  if (identifier.length === 0) {
    throw new ParseError('include package: identifier argument must be non-empty', 0, 0)
  }
}

/**
 * Default package resolver using Node's `require.resolve` via `createRequire`.
 * Works in both CJS and ESM contexts. Throws `PackageLookupError` on miss.
 */
function defaultPackageResolver(
  identifier: string,
  file: string,
  includingFile: string | undefined,
  baseDir: string | undefined,
  resolveFrom: string | string[] | undefined,
): string {
  // Priority: explicit resolveFrom > baseDir (active parse context) >
  // path.dirname(includingFile) (when threaded) > process.cwd() (last resort).
  // Without this baseDir step, package resolution from within a nested file
  // include falls back to cwd, breaking resolution for typical project layouts.
  const from = resolveFrom
    ? (Array.isArray(resolveFrom) ? resolveFrom : [resolveFrom])
    : baseDir
      ? [baseDir]
      : (includingFile ? [nodePath.dirname(includingFile)] : [process.cwd()])

  let resolved: string
  try {
    resolved = getRequire().resolve(`${identifier}/${file}`, { paths: from })
  } catch {
    throw new PackageLookupError(
      `include package("${identifier}", "${file}"): module not found (starting from: ${from.join(', ')})`,
      identifier,
      file,
      0,
      0,
    )
  }

  if (isPnpPath(resolved)) {
    throw new ResolveError(
      `include package("${identifier}", "${file}"): Yarn Berry PnP store paths are not supported. ` +
      `Provide a custom packageResolver option to handle PnP resolution.`,
      `${identifier}/${file}`,
      0,
      0,
    )
  }

  // E11 decision 5: case-sensitive file basename check.
  // On macOS/Windows (case-insensitive FS), require.resolve may return a path
  // with different capitalisation. Check the resolved basename matches exactly.
  const fileParts = file.split('/')
  const expectedBasename = fileParts[fileParts.length - 1] ?? file
  const resolvedBasename = nodePath.basename(resolved)
  if (resolvedBasename !== expectedBasename) {
    throw new PackageLookupError(
      `include package("${identifier}", "${file}"): case mismatch — resolved "${resolvedBasename}" ` +
      `but expected "${expectedBasename}" (E11 decision 5: case-sensitive)`,
      identifier,
      file,
      0,
      0,
    )
  }

  return resolved
}

export class IncludeLoader {
  private opts: ResolveOptions

  // Callbacks set by the caller (resolver.ts) to avoid a circular dependency:
  // they build an included document's tree (frozen) with its own options.
  onBuild!: (ast: AstNode, opts: ResolveOptions) => Obj
  onBuildAsync!: (ast: AstNode, opts: ResolveOptions) => Promise<Obj>

  constructor(opts: ResolveOptions) {
    this.opts = opts
  }

  /** The included root for one `include` of the builder (§2.2), read synchronously. */
  request(r: IncludeRequest): Obj {
    if (r.qualifier.kind === 'package') return this.loadPackage(r.qualifier.identifier, r.path, r.required)
    return this.load(r.path, r.required, r.qualifier.kind === 'file')
  }

  /** {@link request}, reading asynchronously (via `opts.readFile` when set). */
  requestAsync(r: IncludeRequest): Promise<Obj> {
    if (r.qualifier.kind === 'package') return this.loadPackageAsync(r.qualifier.identifier, r.path, r.required)
    return this.loadAsync(r.path, r.required, r.qualifier.kind === 'file')
  }

  /**
   * Resolve an include path to an absolute path.
   * - file() includes resolve relative to CWD (or as absolute paths),
   *   NOT relative to the including file's directory.
   * - Bare includes resolve relative to the including file's directory (baseDir).
   */
  private resolveIncludePath(includePath: string, baseDir: string | undefined, isFile: boolean): string {
    return isFile
      ? nodePath.resolve(includePath)
      : (baseDir ? nodePath.resolve(baseDir, includePath) : nodePath.resolve(includePath))
  }

  load(includePath: string, required: boolean, isFile?: boolean): Obj {
    const { baseDir, includeStack = [] } = this.opts
    const absPath = this.resolveIncludePath(includePath, baseDir, !!isFile)

    if (includeStack.includes(absPath)) {
      throw new ResolveError(`circular include: ${absPath}`, absPath, 0, 0)
    }

    if (includeStack.length >= 50) {
      throw new ResolveError(`include depth limit exceeded (max 50)`, includePath, 0, 0)
    }

    const hasExplicitExt = absPath.endsWith('.conf') || absPath.endsWith('.json') || absPath.endsWith('.properties')

    if (hasExplicitExt) {
      const result = this.loadSingle(absPath)
      if (result !== undefined) return result
      if (required) {
        throw new ResolveError(`required include file not found: ${includePath}`, includePath, 0, 0)
      }
      return new Obj()
    }

    // No extension: merge all found extensions
    // Probe order: .properties, .json, .conf (last wins: each goes on top, §2.2)
    const merged = new Obj(undefined, false, false)
    let foundAny = false
    const probeExts = ['.properties', '.json', '.conf']
    for (const ext of probeExts) {
      const obj = this.loadSingle(`${absPath}${ext}`)
      if (obj !== undefined) {
        // Extension-probe merge: substitutions inside an included file are
        // still file-local at this stage (relativization happens at the
        // caller side after the file-group merges complete). Pass empty
        // prefix so fold uses bare-leaf keys.
        mergeIncluded(merged, obj, [])
        foundAny = true
      }
    }

    if (!foundAny && required) {
      throw new ResolveError(`required include file not found: ${includePath}`, includePath, 0, 0)
    }
    return merged
  }

  async loadAsync(includePath: string, required: boolean, isFile?: boolean): Promise<Obj> {
    const { baseDir, includeStack = [] } = this.opts
    const absPath = this.resolveIncludePath(includePath, baseDir, !!isFile)

    if (includeStack.includes(absPath)) {
      throw new ResolveError(`circular include: ${absPath}`, absPath, 0, 0)
    }

    if (includeStack.length >= 50) {
      throw new ResolveError(`include depth limit exceeded (max 50)`, includePath, 0, 0)
    }

    const hasExplicitExt = absPath.endsWith('.conf') || absPath.endsWith('.json') || absPath.endsWith('.properties')

    if (hasExplicitExt) {
      const result = await this.loadSingleAsync(absPath)
      if (result !== undefined) return result
      if (required) {
        throw new ResolveError(`required include file not found: ${includePath}`, includePath, 0, 0)
      }
      return new Obj()
    }

    // No extension: merge all found extensions
    const merged = new Obj(undefined, false, false)
    let foundAny = false
    const probeExts = ['.properties', '.json', '.conf']
    for (const ext of probeExts) {
      const obj = await this.loadSingleAsync(`${absPath}${ext}`)
      if (obj !== undefined) {
        // Extension-probe merge: substitutions inside an included file are
        // still file-local at this stage (relativization happens at the
        // caller side after the file-group merges complete). Pass empty
        // prefix so fold uses bare-leaf keys.
        mergeIncluded(merged, obj, [])
        foundAny = true
      }
    }

    if (!foundAny && required) {
      throw new ResolveError(`required include file not found: ${includePath}`, includePath, 0, 0)
    }
    return merged
  }

  /**
   * Resolve and load `include package("identifier", "file")`.
   * Validates the identifier and file arguments, resolves via the package resolver,
   * performs cycle detection using a JSON-serialised cycle key, and parses the content.
   */
  // `required` is reserved for future optional-package semantics (E11 decision 7);
  // currently all package lookup failures throw regardless of this flag.
  loadPackage(identifier: string, file: string, _required: boolean): Obj {
    validatePackageIdentifier(identifier)
    validatePackageFile(file, identifier)

    const { includeStack = [], baseDir, resolveFrom, packageResolver, readFileSync } = this.opts
    const cycleKey = JSON.stringify(['package', identifier, file])

    if (includeStack.includes(cycleKey)) {
      throw new ResolveError(
        `circular include: package("${identifier}", "${file}")`,
        `${identifier}/${file}`,
        0, 0,
      )
    }
    if (includeStack.length >= 50) {
      throw new ResolveError(`include depth limit exceeded (max 50)`, `${identifier}/${file}`, 0, 0)
    }

    const resolver: PackageResolver = packageResolver ??
      ((id, f, includingFile, bDir) => defaultPackageResolver(id, f, includingFile, bDir, resolveFrom))

    // The parent .conf's absolute path is not currently threaded through the loader,
    // so `includingFile` is undefined. `baseDir` IS available from the parse context
    // (set by the file-include loader via spread `...this.opts`) and gives the default
    // resolver the right starting directory for `require.resolve`'s `paths`.
    // Custom resolvers MUST handle both arguments being undefined gracefully.
    const resolvedPath = resolver(identifier, file, undefined, baseDir)

    const content = readFileSync(resolvedPath)
    // S3.1 (corrected, xx.hocon E10): empty / whitespace-only / comment-only
    // content is a valid empty document — parseTokens yields an empty object
    // AST, contributing {} (ipk08 and variants). No emptiness guard.
    const tokens = tokenize(content)
    const ast = parseTokens(tokens)
    assertObjectRootedInclude(ast, resolvedPath)
    return this.onBuild(ast, {
      ...this.opts,
      baseDir: nodePath.dirname(resolvedPath),
      includeStack: [...includeStack, cycleKey],
    })
  }

  /**
   * Async variant of `loadPackage`.
   */
  async loadPackageAsync(identifier: string, file: string, _required: boolean): Promise<Obj> {
    validatePackageIdentifier(identifier)
    validatePackageFile(file, identifier)

    const { includeStack = [], baseDir, resolveFrom, packageResolver, readFile, readFileSync } = this.opts
    const cycleKey = JSON.stringify(['package', identifier, file])

    if (includeStack.includes(cycleKey)) {
      throw new ResolveError(
        `circular include: package("${identifier}", "${file}")`,
        `${identifier}/${file}`,
        0, 0,
      )
    }
    if (includeStack.length >= 50) {
      throw new ResolveError(`include depth limit exceeded (max 50)`, `${identifier}/${file}`, 0, 0)
    }

    const resolver: PackageResolver = packageResolver ??
      ((id, f, includingFile, bDir) => defaultPackageResolver(id, f, includingFile, bDir, resolveFrom))

    // The parent .conf's absolute path is not currently threaded through the loader,
    // so `includingFile` is undefined. `baseDir` IS available from the parse context
    // (set by the file-include loader via spread `...this.opts`) and gives the default
    // resolver the right starting directory for `require.resolve`'s `paths`.
    // Custom resolvers MUST handle both arguments being undefined gracefully.
    const resolvedPath = resolver(identifier, file, undefined, baseDir)

    const read = readFile
      ? async (p: string) => readFile(p)
      : async (p: string) => readFileSync(p)

    const content = await read(resolvedPath)
    // S3.1 (corrected, xx.hocon E10): empty / whitespace-only / comment-only
    // content is a valid empty document contributing {} — same rule as loadPackage.
    const tokens = tokenize(content)
    const ast = parseTokens(tokens)
    assertObjectRootedInclude(ast, resolvedPath)
    return this.onBuildAsync(ast, {
      ...this.opts,
      baseDir: nodePath.dirname(resolvedPath),
      includeStack: [...includeStack, cycleKey],
    })
  }

  private loadSingle(candidate: string): Obj | undefined {
    const { readFileSync, includeStack = [] } = this.opts

    if (includeStack.includes(candidate)) {
      throw new ResolveError(`circular include: ${candidate}`, candidate, 0, 0)
    }

    let content: string
    try {
      content = readFileSync(candidate)
    } catch (e: unknown) {
      if (isFileNotFoundError(e)) return undefined
      throw e
    }

    if (candidate.endsWith('.properties')) {
      // A .properties file is always an object.
      return treeFromHocon(propertiesToHoconValue(content) as HoconValue & { kind: 'object' })
    }

    const tokens = tokenize(content)
    // S3.1 (corrected, xx.hocon E10): an empty / whitespace-only / comment-only
    // document parses to the empty object everywhere — the former #105
    // include-path carve-out is now simply the rule; parseTokens on an empty
    // stream yields an empty object AST contributing {}.
    const ast = parseTokens(tokens)
    assertObjectRootedInclude(ast, candidate)
    // Spread all opts to preserve packageResolver / resolveFrom / readFile across nested includes.
    return this.onBuild(ast, {
      ...this.opts,
      baseDir: nodePath.dirname(candidate),
      includeStack: [...includeStack, candidate],
    })
  }

  private async loadSingleAsync(candidate: string): Promise<Obj | undefined> {
    const { readFile, readFileSync, includeStack = [] } = this.opts
    const read = readFile
      ? async (p: string) => readFile(p)
      : async (p: string) => readFileSync(p)

    if (includeStack.includes(candidate)) {
      throw new ResolveError(`circular include: ${candidate}`, candidate, 0, 0)
    }

    let content: string
    try {
      content = await read(candidate)
    } catch (e: unknown) {
      if (isFileNotFoundError(e)) return undefined
      throw e
    }

    if (candidate.endsWith('.properties')) {
      // A .properties file is always an object.
      return treeFromHocon(propertiesToHoconValue(content) as HoconValue & { kind: 'object' })
    }

    const tokens = tokenize(content)
    // S3.1 (corrected, xx.hocon E10): same rule as loadSingle — empty document contributes {}.
    const ast = parseTokens(tokens)
    assertObjectRootedInclude(ast, candidate)
    // Spread all opts to preserve packageResolver / resolveFrom across nested includes.
    return this.onBuildAsync(ast, {
      ...this.opts,
      baseDir: nodePath.dirname(candidate),
      includeStack: [...includeStack, candidate],
    })
  }
}
