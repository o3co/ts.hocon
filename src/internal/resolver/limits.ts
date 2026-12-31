/**
 * The resolver's size limits (ts.hocon#250), as definitions. Their counting
 * and their errors are tested at small limits through withLimitsForTesting,
 * which the package does not export; only the value limit also has a test at
 * its own size (a document whose lists are shared, so it fails in
 * milliseconds).
 */

/**
 * Objects and lists a resolved value may hold, counted once per place they
 * appear (as toObject() builds them; the resolver shares subtrees), the root
 * included. The same limit, with the same message, as later versions,
 * counted on what each API returns (resolveWith after dropping the
 * source-only keys, allowUnresolved after stripping). See value-size.ts.
 */
export const MAX_VALUE_CONTAINERS = 5_000_000

/**
 * Paths the resolver's cache may hold in one resolution: a node per cached
 * path and per path above one, the resolver's working set. A 1.14.x limit
 * only: the cache is this resolver's, so the limit has no counterpart in
 * other versions. See path-cache.ts.
 *
 * A practical value, measured: the worst input measured (ts.hocon#250's
 * `c_i = { v = ${c_(i-1)} {} }`) reaches it in about 2 GB of heap. It is
 * below 1.14.4's own ceiling, V8's limit of 2^24 entries in one Map (1.14.4
 * cached by dotted path strings in a Map, and threw an untyped RangeError
 * "Map maximum size exceeded" past it), so it rejects some inputs 1.14.4
 * loaded: 38,834 or more services built from a 200-key template, where
 * 1.14.4 loaded up to 81,441.
 */
export const MAX_CACHE_NODES = 8_000_000

/**
 * Work that resolving saved previous values may take in one resolution. An
 * object merged over another one, where either holds a substitution, keeps
 * the lower one as a saved value, which holds saved values of its own, so the
 * ways to reach them can double with every level of nesting. Each field and
 * each list element counts one, a field once more for every 16 levels it is
 * deep; a concatenation and a cached object count one for every four parts. A
 * 1.14.x limit only: later
 * versions keep every assignment instead of saved values.
 */
export const MAX_SAVED_WORK = 5_000_000

let savedWork = MAX_SAVED_WORK
let valueContainers = MAX_VALUE_CONTAINERS
let cacheNodes = MAX_CACHE_NODES

/** The limits in effect: the definitions above, except under the test hook. */
export function valueContainerLimit(): number {
  return valueContainers
}

export function cacheNodeLimit(): number {
  return cacheNodes
}

export function savedWorkLimit(): number {
  return savedWork
}

/**
 * Tests only: runs `fn` with lower limits, until it returns or, if it returns
 * a promise, until that settles. Each call restores the limits it found, so
 * nested calls are fine, but async calls must not interleave: two settling
 * out of order would leave one's limit in effect (the limit suites run
 * sequentially). Internal: not reachable through the package's exports.
 */
export function withLimitsForTesting<T>(limits: { valueContainers?: number; cacheNodes?: number; savedWork?: number }, fn: () => T): T {
  const previous = { valueContainers, cacheNodes, savedWork }
  const restore = (): void => {
    valueContainers = previous.valueContainers
    cacheNodes = previous.cacheNodes
    savedWork = previous.savedWork
  }
  valueContainers = limits.valueContainers ?? valueContainers
  cacheNodes = limits.cacheNodes ?? cacheNodes
  savedWork = limits.savedWork ?? savedWork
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
