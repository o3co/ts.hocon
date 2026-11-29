/**
 * Restrictions (xx.hocon `docs/resolution-model.md` §3.4): the part of a
 * lookup path still to be resolved below a value.
 *
 * A restriction is a cursor into the lookup path, never a copy of its suffix:
 * every level of a deep path shares the one path array, and its memo key is
 * an interned id per suffix, computed once per path array. So one reader of an
 * n-level path costs O(n), not O(n²) in copied suffixes and their keys
 * (§10.2 item 10).
 */

import type { Path } from './values.js'

/** A non-empty suffix of a lookup path. Made by {@link Restrictions.of}. */
export class Restriction {
  constructor(
    private readonly path: Path,
    private readonly start: number,
    private readonly keys: readonly string[],
  ) {}

  /** The next key. */
  get head(): string {
    return this.path[this.start]!
  }

  /** The restriction below {@link head}, or undefined when the head is the last key. */
  rest(): Restriction | undefined {
    const next = this.start + 1
    return next < this.path.length ? new Restriction(this.path, next, this.keys) : undefined
  }

  /** A memo key: equal for restrictions with the same keys, whatever path they come from. */
  get key(): string {
    return this.keys[this.start]!
  }

  /** The keys, head first. */
  *segments(): Generator<string> {
    for (let i = this.start; i < this.path.length; i++) yield this.path[i]!
  }
}

/** Makes the restrictions of one resolve, with their interned keys. */
export class Restrictions {
  // Suffix keys of a lookup path array, computed once per array.
  private readonly keysOf = new WeakMap<Path, string[]>()
  // (key text, key of the rest) -> id, so equal suffixes get equal keys.
  private readonly ids = new Map<string, string>()

  /** The suffix of `path` from `start` (`start < path.length`). */
  of(path: Path, start: number): Restriction {
    let keys = this.keysOf.get(path)
    if (keys === undefined) {
      keys = new Array<string>(path.length)
      let below = ''
      for (let i = path.length - 1; i >= 0; i--) {
        const text = `${JSON.stringify(path[i])}${below}`
        let id = this.ids.get(text)
        if (id === undefined) {
          id = `#${this.ids.size}`
          this.ids.set(text, id)
        }
        keys[i] = id
        below = id
      }
      this.keysOf.set(path, keys)
    }
    return new Restriction(path, start, keys)
  }
}
