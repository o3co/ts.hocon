import type { HoconValue } from '../../value.js'
import { cacheNodeLimit } from './limits.js'

/**
 * The resolver's value cache, keyed by path segments. A path per entry, so
 * an entry costs the same whatever its depth (ts.hocon#250: a dotted-string
 * key per entry made the cache's size the cube of the nesting depth). A path
 * and its `[]` form (S13c) are separate entries.
 *
 * Kept small: a path with only a plain value and nothing below it is stored
 * as the bare value in its parent's map; it becomes a node when something is
 * cached below it or in its `[]` form. A cached value is never undefined, so
 * undefined means no entry.
 */
export class PathCacheNode {
  value: HoconValue | undefined = undefined
  listValue: HoconValue | undefined = undefined
  children: Map<string, PathCacheNode | HoconValue> | undefined = undefined
}

type Entry = PathCacheNode | HoconValue

export class PathCache {
  private readonly root = new PathCacheNode()
  private nodes = 0
  private readonly limit = cacheNodeLimit()

  /**
   * onLimit throws, given the limit, when a path would be made past it: the
   * limit in effect when the cache is made (MAX_CACHE_NODES, see limits.ts).
   */
  constructor(private readonly onLimit: (limit: number) => never) {}

  /** The entry at `path`, or undefined when there is none. */
  private entry(path: readonly string[]): Entry | undefined {
    let n: PathCacheNode = this.root
    for (let i = 0; i < path.length; i++) {
      const e = n.children?.get(path[i]!)
      if (e === undefined) return undefined
      if (i === path.length - 1) return e
      if (!(e instanceof PathCacheNode)) return undefined // a bare value has nothing below it
      n = e
    }
    return n
  }

  /** The node at `path`, made (or a bare value made a node) on the way. */
  node(path: readonly string[]): PathCacheNode {
    let n = this.root
    for (const seg of path) n = this.child(n, seg)
    return n
  }

  child(n: PathCacheNode, seg: string): PathCacheNode {
    const e = n.children?.get(seg)
    if (e instanceof PathCacheNode) return e
    const c = new PathCacheNode()
    if (e === undefined) {
      this.reserve(n, seg)
    } else {
      c.value = e // a bare value becomes a node; its path is counted already
    }
    ;(n.children ??= new Map()).set(seg, c)
    return c
  }

  /**
   * Counts the path `seg` below `n` if it is new, before anything is stored
   * there, or fails at the limit.
   */
  reserve(n: PathCacheNode, seg: string): void {
    if (n.children?.has(seg)) return
    if (++this.nodes > this.limit) this.onLimit(this.limit)
  }

  /** Caches value at `seg` below `n`, with nothing below it (reserve first). */
  putLeaf(n: PathCacheNode, seg: string, value: HoconValue): void {
    const e = n.children?.get(seg)
    if (e instanceof PathCacheNode) e.value = value
    else (n.children ??= new Map()).set(seg, value)
  }

  has(path: readonly string[], list: boolean): boolean {
    return this.get(path, list) !== undefined
  }

  get(path: readonly string[], list: boolean): HoconValue | undefined {
    const e = this.entry(path)
    if (e === undefined) return undefined
    if (e instanceof PathCacheNode) return list ? e.listValue : e.value
    return list ? undefined : e
  }

  set(path: readonly string[], list: boolean, value: HoconValue): void {
    PathCache.put(this.node(path), list, value)
  }

  static put(n: PathCacheNode, list: boolean, value: HoconValue): void {
    if (list) n.listValue = value
    else n.value = value
  }

  /** Removes the entry at `path` only; entries below it stay, as before. */
  delete(path: readonly string[]): void {
    if (path.length === 0) {
      this.root.value = undefined
      return
    }
    const parent = this.entry(path.slice(0, -1))
    if (!(parent instanceof PathCacheNode)) return
    const seg = path[path.length - 1]!
    const e = parent.children?.get(seg)
    if (e instanceof PathCacheNode) e.value = undefined
    // An empty node, not nothing: the path stays counted once, as it was.
    else if (e !== undefined) parent.children!.set(seg, new PathCacheNode())
  }
}
