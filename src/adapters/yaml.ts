import YAML from 'yaml'
import { fromMap } from '../value-factory.js'
import type { Config } from '../config.js'
import { ConfigError } from '../errors.js'
import { stripBom } from '../internal/strip-bom.js'
import { MAX_VALUE_DEPTH, MAX_YAML_DEPTH, documentTooDeep, guardStackDepth } from '../internal/depth.js'
import { yamlNesting } from '../internal/yaml-depth.js'

/**
 * Read a YAML document as HOCON config.
 *
 * This is a HOCON library, not a YAML implementation, and the API keeps that
 * boundary. What this package owns is the decoded-tree → HOCON step, exposed
 * directly as {@link fromYamlValue}: root must be a mapping, `${...}` stays
 * literal, NaN and infinity are refused, a multi-document stream is refused,
 * binary becomes its base64 text. How YAML *text* becomes a tree — whether
 * `010` is 8 or 10, whether `no` is a boolean — is the YAML library's answer,
 * not a contract here.
 *
 * `parseYaml` is a convenience front on `yaml` (eemeli), pinned to
 * `version: '1.2'` so a library default cannot drift under it. A caller who
 * needs a different library, version or schema decodes the text themselves and
 * hands the tree to {@link fromYamlValue} — that is the supported way to swap
 * parsers, and it keeps the choice, and its consequences, in the caller's
 * hands:
 *
 * ```ts
 * import jsy from 'js-yaml'
 * const cfg = fromYamlValue(jsy.load(src), 'their-file.yml')
 * ```
 *
 * Integers are ingested losslessly (F0.5): the document is decoded with
 * `intAsBigInt`, so a literal too wide for a JS `number` keeps its digits —
 * `getString` returns them exactly — and one outside int64 is refused rather
 * than rounded. `getNumber` and `toObject` still apply the JS number model, so
 * read large identifiers with `getString`.
 *
 * See the F5.x items in the format-ingestion mapping spec:
 * https://github.com/o3co/xx.hocon/blob/main/docs/format-ingestion-mapping.md
 */
export function parseYaml(input: string, originDescription?: string): Config {
  // version is declared rather than defaulted. The same library returns 8 for
  // `010` under 1.1 and 10 under 1.2, and resolves `no` to false under 1.1 —
  // the Norway problem is a schema choice, not a library defect. F5.1 states no
  // baseline schema — scalar resolution is the library's answer — so the point
  // of declaring the version is that the answer cannot drift under us when a
  // major release moves its default. The library is `yaml` (eemeli) 2.9.x.
  //
  // merge: true is required alongside it — `<<` is a 1.1 feature, so under 1.2
  // it would otherwise stay a literal key and leak into the config (spec F5.2).
  //
  // intAsBigInt: true is the F0.5 half of it. The library decodes an integer
  // into a JS number otherwise, so 9007199254740993 would silently arrive as
  // ...992 — the precision loss the spec forbids. Every integer therefore
  // arrives as a bigint and `convert` narrows the ones a number holds exactly
  // back to number, leaving the rest for the value factory's int64 check.
  const text = stripBom(input)
  // The library composes and converts once per level on the engine's stack,
  // so the text is measured first, from its concrete syntax tree (built
  // without recursion), before anything composes it.
  // The library's concrete-syntax parser re-enters itself once per level it
  // dedents out of, so the scan has its own guard; a stack it exhausts is
  // nested far past the limit.
  const tooDeep = (): ConfigError => new ConfigError(`yaml: ${documentTooDeep(MAX_YAML_DEPTH)}`, '')
  if (guardStackDepth(() => yamlNesting(text), tooDeep) > MAX_YAML_DEPTH) throw tooDeep()
  const docs = YAML.parseAllDocuments(text, { version: '1.2', merge: true, intAsBigInt: true })
  if (docs.length > 1) {
    throw new ConfigError(
      'yaml: multi-document streams are not supported (spec F5.7); a config is one document',
      '',
    )
  }
  const doc = docs[0]
  if (doc === undefined) return fromMap({}, originDescription)
  if (doc.errors.length > 0) {
    throw new ConfigError(`yaml: ${doc.errors[0]?.message ?? 'parse error'}`, '')
  }

  // mapAsMap, because F5.3 cannot be enforced on a plain object: `1:` and
  // `"1":` are distinct YAML keys that both stringify to "1", and an object
  // has already kept one of them by the time this function sees it — the other
  // value is gone with nothing left to notice. A Map keeps both, so the
  // collision is still there to be reported. It also keeps a null key as
  // `null`; the object form turns it into "" rather than "null", which is the
  // key the sibling implementations produce.
  return fromYamlValue(doc.toJS({ mapAsMap: true }), originDescription)
}

/**
 * Build a Config from an already-decoded YAML value tree, produced by whatever
 * YAML library and settings the caller chose. This is the tree-level boundary
 * this module actually owns (spec F5); `parseYaml` is just a default decoder in
 * front of it.
 *
 * Leaf normalization accepts the shapes common across JS YAML libraries, not
 * only the default one: a `Map` (eemeli with `mapAsMap`) has its scalar keys
 * stringified per F5.3, a `Date` (js-yaml 4 timestamps) becomes its ISO string
 * — the same reasoning as F4.2 for TOML dates — and a `Uint8Array` becomes
 * base64 (F5.5), at any size. A `bigint` (a library decoding integers widely)
 * narrows to a number where a double is exact and otherwise keeps its digits,
 * bounded by int64 (F0.5).
 */
export function fromYamlValue(value: unknown, originDescription?: string): Config {
  // An empty document is the empty object, as an empty HOCON document is
  // (S3.1), rather than a root-type failure (spec F5.9).
  if (value === null || value === undefined) return fromMap({}, originDescription)
  const normalized = convert(value, '')
  if (typeof normalized !== 'object' || normalized === null || Array.isArray(normalized)) {
    throw new ConfigError(
      `yaml: document root is ${Array.isArray(normalized) ? 'an array' : typeof normalized}, but a config root must be an object (spec F0.3)`,
      '',
    )
  }
  return fromMap(normalized as Record<string, unknown>, originDescription)
}

/**
 * The decoded tree in the value model's shape. Iterative (an explicit stack,
 * each container finished after its children), so the outcome does not depend
 * on the caller's stack; nesting is bounded by MAX_VALUE_DEPTH levels of
 * collections, the root included, as `fromMap` bounds it, which also stops a
 * cyclic tree (an anchor inside itself). Each check runs at the point a walk
 * would reach it, so errors come in document order.
 */
function convert(root: unknown, rootPath: string): unknown {
  type Todo =
    | { readonly v: unknown; readonly at: string; readonly depth: number }
    | { readonly key: unknown; readonly seen: Map<string, unknown>; readonly at: string }
    | { readonly list: number }
    | { readonly keys: readonly string[] }
  const done: unknown[] = []
  const todo: Todo[] = [{ v: root, at: rootPath, depth: 1 }]
  while (todo.length > 0) {
    const x = todo.pop()!
    if ('list' in x) {
      done.push(done.splice(done.length - x.list))
      continue
    }
    if ('keys' in x) {
      // Object.fromEntries defines own data properties (CreateDataProperty). A
      // `{}` carrier written with `out[k] = …` goes through [[Set]] instead, so a
      // key named `__proto__` hit Object.prototype's setter and vanished — the
      // library had handed it over correctly, and this adapter lost it. Same bug
      // as config.ts's old Object.assign, same fix (F2.9's principle: safety by
      // construction, never by dropping keys).
      const vals = done.splice(done.length - x.keys.length)
      done.push(Object.fromEntries(x.keys.map((k, i) => [k, vals[i]] as const)))
      continue
    }
    if ('key' in x) {
      checkKey(x.key, x.seen, x.at)
      continue
    }
    const { v, at, depth } = x
    const collection = Array.isArray(v) || v instanceof Map ||
      (v !== null && typeof v === 'object' && !(v instanceof Date) && !(v instanceof Uint8Array))
    if (!collection) {
      done.push(convertScalar(v, at))
      continue
    }
    if (depth > MAX_VALUE_DEPTH) {
      throw new ConfigError(
        `yaml: value nested too deeply: more than ${MAX_VALUE_DEPTH} levels of collections, ` +
          `or contains a cycle, at "${at}"`,
        at,
      )
    }
    const below = (k: string): string => (at === '' ? k : `${at}.${k}`)
    if (Array.isArray(v)) {
      todo.push({ list: v.length })
      for (let i = v.length - 1; i >= 0; i--) todo.push({ v: v[i], at: `${at}[${i}]`, depth: depth + 1 })
    } else if (v instanceof Map) {
      // eemeli's mapAsMap shape, and the shape `parseYaml` asks for; scalar keys
      // stringify per F5.3. Each key is checked just before its value is walked.
      const entries = [...v]
      const seen = new Map<string, unknown>()
      // A collection key's text is never used: its check throws first.
      const text = (k: unknown): string => (k !== null && typeof k === 'object' ? '' : String(k))
      todo.push({ keys: entries.map(([k]) => text(k)) })
      for (let i = entries.length - 1; i >= 0; i--) {
        const [k, e] = entries[i]!
        todo.push({ v: e, at: below(text(k)), depth: depth + 1 })
        todo.push({ key: k, seen, at })
      }
    } else {
      const entries = Object.entries(v as Record<string, unknown>)
      todo.push({ keys: entries.map(([k]) => k) })
      for (let i = entries.length - 1; i >= 0; i--) todo.push({ v: entries[i]![1], at: below(entries[i]![0]), depth: depth + 1 })
    }
  }
  return done[0]
}

/** A mapping key, checked against its siblings so far (`seen`), at `atPath`. */
function checkKey(k: unknown, seen: Map<string, unknown>, atPath: string): void {
  if (k !== null && typeof k === 'object') {
    throw new ConfigError(
      `yaml: a collection key at "${atPath}" is not usable as an object key (spec F5.3)`,
      atPath,
    )
  }
  const key = String(k)
  if (seen.has(key)) {
    // Two source keys, one object key: the int 1 and the string "1", ~ and
    // "null", 0x10 and "16". Writing the second would drop the first's
    // value with nothing to show for it, so neither wins (spec F5.3). A Map
    // iterates in insertion order, so this reports the same pair every run
    // and names the keys in the order they were written.
    throw new ConfigError(
      `yaml: sibling mapping keys ${keyForm(seen.get(key))} and ${keyForm(k)} ` +
        `both give the key "${key}"${atPath === '' ? '' : ` at "${atPath}"`}; ` +
        `rename one of them, because one of the two values would otherwise ` +
        `be lost. Quoting a non-string key helps only where that changes ` +
        `the key text, as 0x10 does and 1 does not (spec F5.3)`,
      atPath,
    )
  }
  seen.set(key, k)
}

/** A value that is not a collection, converted. */
function convertScalar(v: unknown, atPath: string): unknown {
  if (v instanceof Date) {
    // js-yaml 4 resolves timestamps to Date. HOCON has no datetime, so the
    // ISO text is the honest form (F4.2's reasoning).
    return v.toISOString()
  }
  if (v instanceof Uint8Array) {
    // !!binary — HOCON has no binary type, so the bytes become base64 text
    // (spec F5.5). This re-encodes what the library decoded rather than echoing
    // the source's own characters, so the result is canonical base64: the
    // library silently drops characters outside the alphabet while decoding, and
    // whitespace/line breaks in the source do not survive.
    return bytesToBase64(v)
  }
  if (typeof v === 'number' && !Number.isFinite(v)) {
    throw new ConfigError(
      `yaml: ${v} at "${atPath}" is not representable in HOCON (spec F0.6)`,
      atPath,
    )
  }
  if (typeof v === 'bigint') {
    // An integer a JS number holds exactly is a number here; a wider one stays
    // a bigint so its digits reach the value model intact (F0.5), where the
    // int64 bound is enforced. Injected trees get the same treatment — another
    // library configured for big integers produces the same shape.
    return isSafeIntegerBigInt(v) ? Number(v) : v
  }
  return v
}

/**
 * Base64 of a byte array, in chunks.
 *
 * `String.fromCharCode(...bytes)` passes every byte as its own argument, which
 * exhausts the call stack somewhere around a megabyte — an embedded
 * certificate or image threw `RangeError` instead of parsing. A chunked loop
 * has no such limit and needs no Node-only API, `parse` being documented as
 * usable in browsers.
 */
function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

/**
 * Render a source key for the F5.3 collision error: a string is quoted, every
 * other scalar shows its type, so the int `1` and the string `"1"` stay apart
 * in the message the way they failed to in the mapping.
 */
function keyForm(k: unknown): string {
  if (typeof k === 'string') return JSON.stringify(k)
  return `${String(k)} (${k === null ? 'null' : typeof k})`
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER)

function isSafeIntegerBigInt(v: bigint): boolean {
  return v <= MAX_SAFE && v >= MIN_SAFE
}
