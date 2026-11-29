import type { HoconValue } from '../../value.js'

/**
 * Trie nodes one resolution may make (ts.hocon#250): a node per cached path
 * and per path above one, the resolver's working set, about 250-370 B each. A
 * 1.14.x limit only: the cache is this resolver's, so the limit has no
 * counterpart in other versions.
 */
export const MAX_CACHE_NODES = 8_000_000

/**
 * The resolver's value cache, keyed by path segments. A node per path, so an
 * entry costs the same whatever its depth (ts.hocon#250: a dotted-string key
 * per entry made the cache's size the cube of the nesting depth). A path and
 * its `[]` form (S13c) are separate entries.
 */
export type PathCacheNode = {
  has: boolean
  value: HoconValue | undefined
  hasList: boolean
  listValue: HoconValue | undefined
  children: Map<string, PathCacheNode> | undefined
}

const newNode = (): PathCacheNode => ({ has: false, value: undefined, hasList: false, listValue: undefined, children: undefined })

export class PathCache {
  private readonly root = newNode()
  private nodes = 0

  /** onLimit throws when a node would be made past MAX_CACHE_NODES. */
  constructor(private readonly onLimit: () => never) {}

  /** The node at `path`, or undefined when none was made. */
  find(path: readonly string[]): PathCacheNode | undefined {
    let n: PathCacheNode | undefined = this.root
    for (const seg of path) {
      n = n.children?.get(seg)
      if (n === undefined) return undefined
    }
    return n
  }

  /** The node at `path`, made on the way if missing. */
  node(path: readonly string[]): PathCacheNode {
    let n = this.root
    for (const seg of path) n = this.child(n, seg)
    return n
  }

  child(n: PathCacheNode, seg: string): PathCacheNode {
    let c = n.children?.get(seg)
    if (c === undefined) {
      if (++this.nodes > MAX_CACHE_NODES) this.onLimit()
      c = newNode()
      ;(n.children ??= new Map()).set(seg, c)
    }
    return c
  }

  has(path: readonly string[], list: boolean): boolean {
    const n = this.find(path)
    return n !== undefined && (list ? n.hasList : n.has)
  }

  get(path: readonly string[], list: boolean): HoconValue | undefined {
    const n = this.find(path)
    if (n === undefined) return undefined
    return list ? n.listValue : n.value
  }

  set(path: readonly string[], list: boolean, value: HoconValue): void {
    PathCache.put(this.node(path), list, value)
  }

  static put(n: PathCacheNode, list: boolean, value: HoconValue): void {
    if (list) {
      n.hasList = true
      n.listValue = value
    } else {
      n.has = true
      n.value = value
    }
  }

  /** Removes the entry at `path` only; entries below it stay, as before. */
  delete(path: readonly string[]): void {
    const n = this.find(path)
    if (n === undefined) return
    n.has = false
    n.value = undefined
  }
}
