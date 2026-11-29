import { parse as parseToml } from 'smol-toml'
import { fromMap } from '../value-factory.js'
import type { Config } from '../config.js'
import { ConfigError } from '../errors.js'
import { stripBom } from '../internal/strip-bom.js'
import { MAX_TOML_DEPTH, depthError, documentTooDeep } from '../internal/depth.js'

/**
 * Read a TOML document as HOCON config, via `smol-toml`.
 *
 * TOML's types line up with HOCON's apart from dates: HOCON has no datetime, so
 * all four TOML date-time types become their RFC 3339 string forms, which is
 * the honest representation rather than a lossy number (spec F4.2).
 *
 * `smol-toml` refuses an integer it cannot represent losslessly, so a value past
 * the safe-integer range is an error here rather than silently rounded — go's
 * adapter accepts those, its int64 being wide enough (spec F0.5).
 *
 * See the F4.x items in the format-ingestion mapping spec:
 * https://github.com/o3co/xx.hocon/blob/main/docs/format-ingestion-mapping.md
 */
export function parseTomlConfig(input: string, originDescription?: string): Config {
  let doc: Record<string, unknown>
  try {
    // smol-toml recurses once per level of inline tables and arrays; its own
    // count stops it at MAX_TOML_DEPTH levels, the root table included (its
    // `maxDepth` counts the levels below the root).
    doc = parseToml(stripBom(input), { maxDepth: MAX_TOML_DEPTH - 1 }) as Record<string, unknown>
  } catch (e) {
    if (e instanceof Error && /excessively nested/.test(e.message)) throw depthError(`toml: ${documentTooDeep(MAX_TOML_DEPTH)}`)
    throw e
  }
  return fromMap(convert(doc) as Record<string, unknown>, originDescription)
}

/**
 * The decoded document in the value model's shape. Iterative (an explicit
 * stack, each container finished after its children): table headers
 * (`[a.b.c]`) nest without smol-toml's count, and the walk must not nest the
 * engine's stack for them. Each check runs where a walk would reach it, so
 * errors come in document order.
 */
function convert(root: unknown): unknown {
  type Todo =
    | { readonly v: unknown; readonly at: string }
    | { readonly list: number }
    | { readonly keys: readonly string[] }
  const done: unknown[] = []
  const todo: Todo[] = [{ v: root, at: '' }]
  while (todo.length > 0) {
    const x = todo.pop()!
    if ('list' in x) {
      done.push(done.splice(done.length - x.list))
      continue
    }
    if ('keys' in x) {
      // Object.fromEntries defines own data properties; the `{}` carrier this
      // replaced assigned through [[Set]], so a table named `__proto__` hit
      // Object.prototype's setter and disappeared (`[a.__proto__]` yielded
      // `{"a":{}}`). smol-toml hands it over correctly — the loss was here.
      // F2.9's principle: preserve every key, be safe by construction.
      const vals = done.splice(done.length - x.keys.length)
      done.push(Object.fromEntries(x.keys.map((k, i) => [k, vals[i]] as const)))
      continue
    }
    const { v, at } = x
    if (Array.isArray(v)) {
      todo.push({ list: v.length })
      for (let i = v.length - 1; i >= 0; i--) todo.push({ v: v[i], at: `${at}[${i}]` })
    } else if (v instanceof Date) {
      // TomlDate.toISOString() renders each of the four TOML date-time types in
      // its own shape: offset, local date-time, date only, time only. It always
      // writes milliseconds, so `07:32:00` comes back as `07:32:00.000`; trailing
      // zeros are dropped to keep the source's own precision, which is what
      // F4.2 pins and what Go's RFC3339Nano already did.
      done.push(v.toISOString().replace(/\.(\d*?)0+(?=Z?$)/, (_m, keep: string) => (keep ? `.${keep}` : '')))
    } else if (v !== null && typeof v === 'object') {
      const entries = Object.entries(v as Record<string, unknown>)
      todo.push({ keys: entries.map(([k]) => k) })
      for (let i = entries.length - 1; i >= 0; i--) {
        const [k, e] = entries[i]!
        todo.push({ v: e, at: at === '' ? k : `${at}.${k}` })
      }
    } else if (typeof v === 'number' && !Number.isFinite(v)) {
      throw new ConfigError(
        `toml: ${v} at "${at}" is not representable in HOCON (spec F0.6)`,
        at,
      )
    } else {
      done.push(v)
    }
  }
  return done[0]
}
