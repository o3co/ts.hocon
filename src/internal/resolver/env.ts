/** The environment lookup of xx.hocon `docs/resolution-model.md` §7.2 step 3. */

import { Lst, Scalar, type Subst, type Val } from './values.js'

export type Env = Readonly<Record<string, string | undefined>>

/** The environment as one resolve reads it. */
export class Environment {
  /** The list of each `NAME` read as `${NAME[]}`: made once, as many places may hold it. */
  private readonly lists = new Map<string, Lst | undefined>()

  constructor(private readonly env: Env) {}

  /** What the environment holds for `s` (E17): the full dotted path first, then the path as written in an included file. */
  lookup(s: Subst): Val | undefined {
    const names = [s.path.join('.')]
    if (s.prefixLen > 0) names.push(s.path.slice(s.prefixLen).join('.'))
    for (const name of names) {
      const value = s.listSuffix ? this.list(name) : this.scalar(name)
      if (value !== undefined) return value
    }
    return undefined
  }

  private scalar(name: string): Scalar | undefined {
    const value = variable(this.env, name)
    return value === undefined ? undefined : new Scalar(value, 'string', true)
  }

  /** S13c: NAME_0, NAME_1, … as a list; the first name whose _0 is set wins entirely. */
  private list(name: string): Lst | undefined {
    if (this.lists.has(name)) return this.lists.get(name)
    const items: Val[] = []
    for (let item = this.scalar(`${name}_0`); item !== undefined; item = this.scalar(`${name}_${items.length}`)) items.push(item)
    const list = items.length === 0 ? undefined : new Lst(items, true)
    if (list !== undefined) list.final = true // only scalars
    this.lists.set(name, list)
    return list
  }
}

/**
 * The environment variable `name`, or undefined when it is not set. Own keys
 * only: the environment is a plain object (process.env, or the caller's
 * `env`), so `env[name]` would answer `${?constructor}` or `${?toString}`
 * from Object.prototype (#228).
 */
function variable(env: Env, name: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined
}
