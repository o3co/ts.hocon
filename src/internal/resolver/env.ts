/** The environment lookup of xx.hocon `docs/resolution-model.md` §7.2 step 3. */

import { Lst, Scalar, type Subst, type Val } from './values.js'

export type Env = Readonly<Record<string, string | undefined>>

/** What `env` holds for `s` (E17): the full dotted path first, then the path as written in an included file. */
export function fromEnv(env: Env, s: Subst): Val | undefined {
  const names = [s.path.join('.')]
  if (s.prefixLen > 0) names.push(s.path.slice(s.prefixLen).join('.'))
  if (s.listSuffix) {
    // S13c: NAME_0, NAME_1, … as a list; the first name whose _0 is set wins
    // entirely.
    for (const base of names) {
      if (variable(env, `${base}_0`) === undefined) continue
      const items: Val[] = []
      for (let i = 0; ; i++) {
        const v = variable(env, `${base}_${i}`)
        if (v === undefined) break
        items.push(new Scalar(v, 'string', true))
      }
      return new Lst(items, true)
    }
    return undefined
  }
  for (const name of names) {
    const value = variable(env, name)
    if (value !== undefined) return new Scalar(value, 'string', true)
  }
  return undefined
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
