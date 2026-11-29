/**
 * The resolver's size limits (ts.hocon#250), as definitions. Neither is
 * tested at its size: the tests check the counting and the errors at small
 * limits through withLimitsForTesting, which the package does not export.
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
 * 2^24 is a theoretical value: V8's limit on the entries of one Map, which
 * 1.14.4's cache (a Map keyed by dotted path strings) already hit, throwing
 * a RangeError "Map maximum size exceeded" past it. On the shapes measured,
 * this limit stops at the same size (16,759 copies of a 1,000-key object;
 * 81,441 services built from a 200-key template). That is evidence, not a
 * guarantee: this cache also counts the paths above a cached one, and keeps
 * a path and its `[]` form in one node.
 */
export const MAX_CACHE_NODES = 2 ** 24

let valueContainers = MAX_VALUE_CONTAINERS
let cacheNodes = MAX_CACHE_NODES

/** The limits in effect: the definitions above, except under the test hook. */
export function valueContainerLimit(): number {
  return valueContainers
}

export function cacheNodeLimit(): number {
  return cacheNodes
}

/**
 * Tests only: runs `fn` with lower limits, until it returns or, if it returns
 * a promise, until that settles. Internal: not reachable through the
 * package's exports.
 */
export function withLimitsForTesting<T>(limits: { valueContainers?: number; cacheNodes?: number }, fn: () => T): T {
  const previous = { valueContainers, cacheNodes }
  const restore = (): void => {
    valueContainers = previous.valueContainers
    cacheNodes = previous.cacheNodes
  }
  valueContainers = limits.valueContainers ?? valueContainers
  cacheNodes = limits.cacheNodes ?? cacheNodes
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
