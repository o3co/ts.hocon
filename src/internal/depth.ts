/**
 * Bounds on how deep a config tree may go, and the words for saying so.
 *
 * Two different limits live here because two different things can be too deep.
 *
 * {@link MAX_PATH_SEGMENTS} bounds a *name* that maps to a path — an
 * environment variable's `__` segments, a Properties file's dotted key. One
 * name produces one arbitrarily deep chain, so the input needed to exhaust the
 * stack is tiny: a single long string, no structure required. rs.hocon and
 * py.hocon cap the same mapping at 64, and this repeats that number so a name
 * that mounts in one implementation mounts in the other.
 *
 * A *value* — one that substitutions build, far deeper than any document,
 * or one handed to `fromMap` — is capped at {@link MAX_VALUE_DEPTH} = 3,000
 * levels of objects and lists, and so is a HOCON *document*: the parser walks
 * on an explicit stack and counts. Each format adapter's reader has a fixed
 * count of its own (below). Every limit is the same on every host and from
 * every caller; tests/parse-depth-matrix.test.ts holds them with 80% of the
 * stack used, cold, on every OS and Node version CI runs.
 *
 * {@link guardStackDepth} stays behind them as a backstop: it turns an
 * engine's `RangeError` into whichever error the calling entry point's
 * contract names — `ParseError` from `parse`, `ConfigError` from the adapters
 * — so a stack exhaustion nobody foresaw is never an error type the
 * documented `catch` misses.
 */

import { ConfigError } from '../errors.js'

/**
 * Ceiling on the number of path segments one name may map to (F1.2 for env,
 * S23.x for Properties). Matches rs.hocon's and py.hocon's limit.
 */
export const MAX_PATH_SEGMENTS = 64

/**
 * The deepest a value may nest: objects and lists, the root object included.
 * The resolver counts it while it converts a resolved value to public values,
 * and `fromMap` while it coerces its input (where it also stops a cyclic
 * input). It holds for a document nested this deep too, though the parser's
 * own guard below usually stops one first. Substitutions can build a value
 * far deeper than the document (a chain `c_i = { v = ${c_(i-1)} }` nests one
 * level per line, and every field holds its own copy, so the output grows as
 * the square of its depth). Every walk of a value tree past these two is
 * iterative, so with this count the cut-off is this number on every host and
 * from every caller, not wherever the engine's stack ran out.
 */
export const MAX_VALUE_DEPTH = 3000

/**
 * The most objects and lists a resolved value may hold, counted once per
 * place while the resolver converts it to public values; past it the resolve
 * fails with a `ResolveError` ("resolved value too large"). It is counted on
 * the value each entry point returns: `parse`, `parseAsync` and
 * `Config.resolve()` on the resolved root, `Config.resolveWith()` after the
 * source-only keys are dropped, and under `allowUnresolved` after the
 * unresolved fields are stripped (internal/resolver/resolver.ts passes
 * {@link valueContainerLimit} to the conversion). Memory follows containers
 * (a public object costs about 225–450 B, a scalar far less), and
 * substitutions can build a value whose size is quadratic in the document's
 * (`w_i = ${s_i} ${s_i}` / `s_i = {x = ${w_(i-1)}}` holds (N+1)(N+2)
 * containers), so the depth bound alone does not bound memory. The count is
 * taken after the conversion, which builds each distinct value once, so it
 * rejects a value that, expanded once per place (as `toObject()` builds it),
 * would theoretically take about 1–2 GB at those costs, instead of letting
 * that expansion end in an out-of-memory crash. Every pinned §10.3 "loads"
 * row stays under it (the largest, `ring_obj16_pad1000`, holds 2.23 M). The
 * same value and message as the 1.14.x patch (ts#250); xx.hocon#156 decides
 * the cross-implementation budget.
 *
 * The value is a definition, not a measurement: its counting and its error
 * are tested at small limits through {@link withLimitsForTesting}, which the
 * package does not export (tests/value-size-cap.test.ts).
 */
export const MAX_VALUE_CONTAINERS = 5_000_000

let valueContainers = MAX_VALUE_CONTAINERS

/** The value-size limit in effect: {@link MAX_VALUE_CONTAINERS}, except under the test hook. */
export function valueContainerLimit(): number {
  return valueContainers
}

/**
 * Tests only: runs `fn` with a lower value-size limit, until it returns or,
 * if it returns a promise, until that settles. Each call restores the limit it
 * found, so nested calls are fine, but async calls must not interleave: two
 * settling out of order would leave one's limit in effect (the suites that use
 * it run sequentially). Internal: not reachable through the package's exports.
 * The same hook, with the same name, as the 1.14.x line's
 * internal/resolver/limits.ts.
 */
export function withLimitsForTesting<T>(limits: { valueContainers?: number }, fn: () => T): T {
  const previous = valueContainers
  const restore = (): void => {
    valueContainers = previous
  }
  valueContainers = limits.valueContainers ?? valueContainers
  let result: T
  try {
    result = fn()
  } catch (e) {
    restore()
    throw e
  }
  if (result instanceof Promise) return result.finally(restore) as T
  restore()
  return result
}

/**
 * The message for a HOCON document nested past {@link MAX_VALUE_DEPTH}: the
 * parser counts the objects and lists open around each token, the root
 * included, and stops there with a `ParseError` at the token that went one
 * level too deep. The parser walks on an explicit stack, so the count, not
 * the engine's stack, is the limit, and it is the value bound's own number:
 * whatever `renderHocon` writes, `parse` reads back.
 */
export const PARSE_DEPTH_MESSAGE = documentTooDeep(MAX_VALUE_DEPTH)

/** "document nested too deeply: more than `max` levels of objects and lists". */
export function documentTooDeep(max: number): string {
  return `document nested too deeply: more than ${max} levels of objects and lists`
}

/*
 * Each format adapter's reader has a fixed count of its own, the root
 * included, checked before the engine's stack can run out. json5's parser and
 * jsonc's decoder walk on an explicit stack, so theirs is the value bound. The
 * TOML and YAML libraries recurse once per level in their own code, so theirs
 * are measured: the deepest document the library reads, cold, from a caller
 * that has used 80% of the stack, on ubuntu, macos and windows × Node 22 / 24
 * / 26, at 85% and rounded down to a hundred (tests/parse-depth-matrix.test.ts
 * holds them on every CI host).
 */
/** json5: counted by its parser (iterative). */
export const MAX_JSON5_DEPTH = MAX_VALUE_DEPTH
/** jsonc: counted by a scan of the text; the decoder is iterative. */
export const MAX_JSONC_DEPTH = MAX_VALUE_DEPTH
/**
 * toml: every table and array, root included. smol-toml's own `maxDepth`
 * stops its recursion (inline tables and arrays), and the conversion counts
 * the rest (table headers do not recurse). The library read 340–429 levels;
 * 340 × 0.85, rounded down (#252).
 */
export const MAX_TOML_DEPTH = 200
/**
 * yaml: measured on the text before the library composes it (an alias counts
 * as deep as its anchor's node). The library read 105–146 levels; 105 × 0.85
 * is 89, and 80 is the documented limit (#253).
 */
export const MAX_YAML_DEPTH = 80

/** Whether a mapped path is over {@link MAX_PATH_SEGMENTS}. */
export function tooDeep(segments: number): boolean {
  return segments > MAX_PATH_SEGMENTS
}

/**
 * Run `fn`, turning a `RangeError` from stack exhaustion into `wrap(message)`.
 *
 * The message names the possibilities rather than asserting one, because from
 * inside the handler they are indistinguishable: input nested past what the
 * engine's stack holds, a *cyclic* input structure (an object that contains
 * itself, decoded by a document parser), or — least likely — a cycle in this library.
 * Naming only depth would send a reader looking for nesting that is not there.
 *
 * Only stack-exhaustion `RangeError`s are converted. A `RangeError` thrown for
 * any other reason is rethrown untouched, so a genuine range bug is not
 * relabelled as a depth problem.
 */
export function guardStackDepth<T>(fn: () => T, wrap: (message: string) => Error): T {
  try {
    return fn()
  } catch (e) {
    if (!isStackOverflow(e)) throw e
    throw wrap(STACK_MESSAGE)
  }
}

const STACK_MESSAGE =
  "input is nested too deeply for this engine's stack, or contains a cycle " +
  '(flatten the document, or break the cycle)'

/**
 * V8, JavaScriptCore and SpiderMonkey all report stack exhaustion as a
 * `RangeError`, with three different messages — so the message is matched
 * loosely and the type is what actually gates. `RangeError` from any other
 * cause (`toFixed(101)`, an invalid array length) keeps its own identity.
 */
function isStackOverflow(e: unknown): boolean {
  if (!(e instanceof RangeError)) return false
  const m = e.message.toLowerCase()
  return (
    m.includes('call stack') || // V8: "Maximum call stack size exceeded"
    m.includes('recursion') || // SpiderMonkey: "too much recursion"
    m.includes('stack overflow') // JavaScriptCore
  )
}

/** The `ConfigError` shape the adapters and the value factory both want. */
export function depthError(message: string): ConfigError {
  return new ConfigError(message, '')
}

/**
 * {@link guardStackDepth} for a promise-returning `fn`.
 *
 * The `await` sits inside the `try` deliberately: the async parse path can
 * exhaust the stack either synchronously, before it yields, or in a
 * continuation after an `await`, and only awaiting inside catches both. A bare
 * `try { return fn() }` would return the rejected promise untouched.
 */
export async function guardStackDepthAsync<T>(
  fn: () => Promise<T>,
  wrap: (message: string) => Error,
): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    if (!isStackOverflow(e)) throw e
    throw wrap(STACK_MESSAGE)
  }
}
