export class ParseError extends Error {
  constructor(
    message: string,
    public readonly line: number,
    public readonly col: number,
    public readonly file?: string,
  ) {
    super(message)
    this.name = 'ParseError'
  }
}

export class ResolveError extends Error {
  constructor(
    message: string,
    public readonly path: string,
    public readonly line: number,
    public readonly col: number,
    public readonly file?: string,
  ) {
    super(message)
    this.name = 'ResolveError'
  }
}

/**
 * Thrown when a resolve passes a limit of xx.hocon `docs/resolution-model.md`:
 *
 * - After a cycle break (§10.3, E24): more than 100,000 lookups, or more than
 *   10,000 weight units per document value built, inside the region of an
 *   optional substitution that broke a cycle. The message contains
 *   "resolution limit exceeded after a cycle break".
 * - The size of a value (§10.4, E25): substitutions add more than 5,000,000
 *   units to the document's own size (each value is one unit, and a string or a
 *   key adds one per 16 bytes). The message contains "resolved value too
 *   large".
 *
 * No optional substitution catches it; it aborts the whole resolve. Extends
 * `ResolveError`, so a `catch` for `ResolveError` still handles it.
 */
export class ResolutionLimitError extends ResolveError {
  constructor(message: string, path: string, line: number, col: number, file?: string) {
    super(message, path, line, col, file)
    this.name = 'ResolutionLimitError'
  }
}

/**
 * Thrown when `include package("id", "file")` resolution fails because the
 * package cannot be located via `require.resolve` or a custom `packageResolver`.
 * Extends `ResolveError` so callers who catch `ResolveError` still handle it,
 * while callers who need to distinguish a missing-package error can use:
 *   `if (err instanceof PackageLookupError) { ... }`
 */
export class PackageLookupError extends ResolveError {
  constructor(
    message: string,
    public readonly identifier: string,
    public readonly packageFile: string,
    line: number,
    col: number,
  ) {
    super(message, `${identifier}/${packageFile}`, line, col)
    this.name = 'PackageLookupError'
  }
}

export class ConfigError extends Error {
  constructor(
    message: string,
    public readonly path: string,
  ) {
    super(message)
    this.name = 'ConfigError'
  }
}

/** Thrown when a getter is called on a Config whose value (or any transitive
 *  parent) contains an unresolved substitution placeholder. E12 decision 12.
 *  Use `instanceof NotResolvedError` to detect; also passes `instanceof ConfigError`. */
export class NotResolvedError extends ConfigError {
  /**
   * @param detail Why the value is not resolved. Defaults to the getter
   *   case: the Config has not been resolved yet.
   */
  constructor(path: string, detail = 'call resolve() first') {
    super(`value at path "${path}" is not resolved (${detail})`, path)
    this.name = 'NotResolvedError'
  }
}
