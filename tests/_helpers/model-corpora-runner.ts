// Copyright 2026 1o1 Co. Ltd.
// SPDX-License-Identifier: Apache-2.0
//
// tests/_helpers/model-corpora-runner.ts
// The runner for xx.hocon's model corpora (testdata/model-corpora/, fetched by
// `make testdata` into tests/testdata/model-corpora/): each set's README says
// what a runner compares. A record is one JSON line: a HOCON document and the
// reference model's outcome in strict and allowUnresolved mode. This module
// reads a set (rejecting any field it does not know), resolves each document
// in both modes, and turns every comparison into a Failure for
// tests/_helpers/known-gaps.ts. The vocabulary of ts.hocon (its error classes,
// its model values) is mapped to the corpora's here, at the boundary.

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { ConfigError, NotResolvedError, ParseError, ResolutionLimitError, ResolveError } from '../../src/errors.js'
import { parseStringWithOptions } from '../../src/parse.js'
import { SubstitutionResolver } from '../../src/internal/resolver/substitution-resolver.js'
import { Concat, Lst, Obj, Partial, Scalar, Subst, Unresolved, type Val } from '../../src/internal/resolver/values.js'
import type { Config } from '../../src/config.js'
import type { ReadonlyHoconValue } from '../../src/value.js'
import type { Failure } from './known-gaps.js'

// ── Order-preserving JSON ─────────────────────────────────────────────────────
// The order of a value's keys is an outcome (resolution-model §8.3), and a JS
// object puts integer-like keys ("0", "1") first, so JSON.parse would lose it.
// An object is read as a Map, which keeps its keys in order.

export type Json = null | boolean | number | string | Json[] | Map<string, Json>

/** `text` as JSON, every object a Map with its keys in order. */
export function parseOrderedJson(text: string): Json {
  let i = 0
  const ws = (): void => {
    while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++
  }
  const fail = (what: string): never => {
    throw new SyntaxError(`JSON: ${what} at offset ${i}`)
  }
  const value = (): Json => {
    ws()
    const c = text[i]
    if (c === '{') {
      i++
      const m = new Map<string, Json>()
      ws()
      if (text[i] === '}') {
        i++
        return m
      }
      for (;;) {
        ws()
        if (text[i] !== '"') fail('expected a key')
        const k = string()
        ws()
        if (text[i++] !== ':') fail('expected ":"')
        if (m.has(k)) fail(`duplicate key ${JSON.stringify(k)}`)
        m.set(k, value())
        ws()
        if (text[i] === ',') {
          i++
          continue
        }
        if (text[i++] === '}') return m
        fail('expected "," or "}"')
      }
    }
    if (c === '[') {
      i++
      const a: Json[] = []
      ws()
      if (text[i] === ']') {
        i++
        return a
      }
      for (;;) {
        a.push(value())
        ws()
        if (text[i] === ',') {
          i++
          continue
        }
        if (text[i++] === ']') return a
        fail('expected "," or "]"')
      }
    }
    if (c === '"') return string()
    const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 64))
    if (m === null) return fail('unexpected token')
    i += m[0].length
    return JSON.parse(m[0]) as Json
  }
  const string = (): string => {
    const start = i
    i++
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
    if (i >= text.length) fail('unterminated string')
    i++
    return JSON.parse(text.slice(start, i)) as string
  }
  const v = value()
  ws()
  if (i !== text.length) fail('trailing text')
  return v
}

/** `v` as JSON text, keys in their order (how two values are compared and shown). */
export function showJson(v: Json): string {
  if (v instanceof Map) return `{${[...v].map(([k, x]) => `${JSON.stringify(k)}:${showJson(x)}`).join(',')}}`
  if (Array.isArray(v)) return `[${v.map(showJson).join(',')}]`
  return JSON.stringify(v)
}

const clip = (s: string, n = 400): string => (s.length > n ? `${s.slice(0, n)}…` : s)

// ── Records ───────────────────────────────────────────────────────────────────
// A field outside these fails the record rather than being ignored: a record
// that asserts something this runner does not check must not pass here.

/** The corpora's error categories (resolution-model §0). Any other fails the record. */
export const CATEGORIES: ReadonlySet<string> = new Set(['parse', 'ResolveError', 'CycleError', 'NotResolved', 'TypeError', 'ResolutionLimit'])

const GETTER_ERRORS: ReadonlySet<string> = new Set(['TypeError', 'NotResolved'])

/** A set's record fields: `lbStatus` (sibling set only) is metadata, never compared. */
export const RECORD_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'sibling-set': ['name', 'family', 'document', 'lbStatus', 'strict', 'allowUnresolved'],
  'concat-join-set': ['name', 'family', 'document', 'strict', 'allowUnresolved'],
}

export type Mode = 'strict' | 'allowUnresolved'
export const MODES: readonly Mode[] = ['strict', 'allowUnresolved']

export interface CorpusRecord {
  readonly name: string
  readonly family: string
  readonly document: string
  readonly strict: Map<string, Json>
  readonly allowUnresolved: Map<string, Json>
}

const sameKeys = (m: Map<string, Json>, keys: readonly string[]): boolean =>
  m.size === keys.length && keys.every(k => m.has(k))

/** What is wrong with one mode's expected outcome: empty when the runner knows all of it. */
function modeProblems(mode: Mode, o: Json | undefined): string[] {
  if (!(o instanceof Map)) return [`${mode} is not an object`]
  const outcome = o.get('outcome')
  if (outcome === 'error') {
    if (!sameKeys(o, ['outcome', 'category'])) return [`${mode}: an error has fields ${showJson([...o.keys()])}, not outcome and category`]
    const c = o.get('category')
    return typeof c === 'string' && CATEGORIES.has(c) ? [] : [`${mode}: unknown category ${showJson(c ?? null)}`]
  }
  if (outcome !== 'value') return [`${mode}: unknown outcome ${showJson(outcome ?? null)}`]
  if (mode === 'strict') {
    return sameKeys(o, ['outcome', 'value']) ? [] : [`strict: a value has fields ${showJson([...o.keys()])}, not outcome and value`]
  }
  const want = ['outcome', 'isResolved', 'getters', 'keptForm', 'keptWeight']
  if (!sameKeys(o, want)) return [`allowUnresolved: a value has fields ${showJson([...o.keys()])}, not ${want.join(', ')}`]
  const problems: string[] = []
  if (typeof o.get('isResolved') !== 'boolean') problems.push('allowUnresolved: isResolved is not a boolean')
  if (!Number.isInteger(o.get('keptWeight'))) problems.push('allowUnresolved: keptWeight is not an integer')
  const getters = o.get('getters')
  if (!(getters instanceof Map)) return [...problems, 'allowUnresolved: getters is not an object']
  for (const [p, g] of getters) {
    const ok = g instanceof Map && g.size === 1 && (
      g.has('value') ||
      (g.has('error') && GETTER_ERRORS.has(g.get('error') as string)) ||
      (g.has('missing') && g.get('missing') === true))
    if (!ok) problems.push(`allowUnresolved: getter ${p} is ${showJson(g)}, not {value}, {error: TypeError | NotResolved} or {missing: true}`)
  }
  return problems
}

/** One line of a shard as a record, or what is wrong with it. */
export function readRecord(set: string, family: string, line: string): { record?: CorpusRecord; problems: string[] } {
  let r: Json
  try {
    r = parseOrderedJson(line)
  } catch (e) {
    return { problems: [`not JSON: ${(e as Error).message}`] }
  }
  if (!(r instanceof Map)) return { problems: ['not a JSON object'] }
  const fields = RECORD_FIELDS[set]
  if (fields === undefined) return { problems: [`unknown set ${set}`] }
  const problems: string[] = []
  for (const k of r.keys()) if (!fields.includes(k)) problems.push(`unknown field ${JSON.stringify(k)}`)
  for (const k of fields) if (!r.has(k)) problems.push(`missing field ${JSON.stringify(k)}`)
  if (typeof r.get('name') !== 'string') problems.push('name is not a string')
  if (typeof r.get('document') !== 'string') problems.push('document is not a string')
  if (r.get('family') !== family) problems.push(`family ${showJson(r.get('family') ?? null)} is not its shard's (${family})`)
  for (const mode of MODES) if (r.has(mode)) problems.push(...modeProblems(mode, r.get(mode)))
  if (problems.length > 0) return { problems }
  return {
    record: {
      name: r.get('name') as string,
      family,
      document: r.get('document') as string,
      strict: r.get('strict') as Map<string, Json>,
      allowUnresolved: r.get('allowUnresolved') as Map<string, Json>,
    },
    problems,
  }
}

/**
 * A record's digest: its compared fields (name, family, document and both
 * modes' expected outcomes, keys in order), never `lbStatus`. It pins which
 * form of a record the fetched corpus holds.
 */
export function recordDigest(r: CorpusRecord): string {
  const text = showJson([r.name, r.family, r.document, r.strict, r.allowUnresolved])
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/** A set's shards (`<family>.jsonl`), sorted; a set with none (or no directory) throws. */
export function setShards(dir: string): string[] {
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    throw new Error(`${dir} is missing: run \`make testdata\``)
  }
  const shards = files.filter(f => f.endsWith('.jsonl')).sort()
  if (shards.length === 0) throw new Error(`${dir} has no <family>.jsonl shard: run \`make testdata\``)
  // The README says how many families the set has; a shard short is a set short.
  const m = /\((\d+) families:/.exec(readFileSync(join(dir, 'README.md'), 'utf-8'))
  if (m === null) throw new Error(`${dir}/README.md does not say how many families the set has`)
  if (Number(m[1]) !== shards.length) {
    throw new Error(`${dir}: its README says ${m[1]} families, the directory has ${shards.length} shards (${shards.join(', ')})`)
  }
  return shards
}

/** A shard's records: an empty shard, a duplicate name, or a record with any problem throws, naming the record. */
export function shardRecords(set: string, dir: string, shard: string): CorpusRecord[] {
  const family = shard.slice(0, -'.jsonl'.length)
  const lines = readFileSync(join(dir, shard), 'utf-8').split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (lines.length === 0) throw new Error(`${set}/${shard} is empty`)
  const out: CorpusRecord[] = []
  const seen = new Set<string>()
  lines.forEach((line, i) => {
    const { record, problems } = readRecord(set, family, line)
    const at = `${set}/${shard} line ${i + 1}${record === undefined ? '' : ` (${record.name})`}`
    if (record === undefined) throw new Error(`${at}: ${problems.join('; ')}`)
    if (seen.has(record.name)) throw new Error(`${at}: duplicate record name`)
    seen.add(record.name)
    out.push(record)
  })
  return out
}

// ── ts.hocon at the boundary ──────────────────────────────────────────────────

/** A scalar as the corpora write it: a number, a boolean, null, or a string. */
function scalarJson(raw: string, valueType: string): Json {
  if (valueType === 'number') return Number(raw)
  if (valueType === 'boolean') return raw === 'true'
  if (valueType === 'null') return null
  return raw
}

/** A public value as JSON, keys in order (the strict `value`). */
export function publicJson(v: ReadonlyHoconValue): Json {
  if (v.kind === 'scalar') return scalarJson(v.raw, v.valueType)
  if (v.kind === 'array') return v.items.map(publicJson)
  return new Map([...v.fields].map(([k, x]) => [k, publicJson(x)]))
}

/**
 * ts.hocon's kept form of a model value in the corpora's encoding (README
 * "keptForm"; the model's `canonical()`): a field keeping several entries is
 * `$stack`, a merge stack kept as a value of its own `$merge`, a substitution
 * kept unresolved `$subst`, a kept concatenation `$concat`; a key starting
 * with `$` gets one more.
 */
export function keptForm(v: Val): Json {
  if (v instanceof Scalar) return scalarJson(v.raw, v.valueType)
  if (v instanceof Lst) return v.items.map(keptForm)
  if (v instanceof Obj) {
    return new Map([...v.fields].map(([k, s]) => [
      k.startsWith('$') ? `$${k}` : k,
      s.stack.length === 1 ? keptForm(s.stack[0]!) : new Map([['$stack', s.stack.map(keptForm)]]),
    ]))
  }
  if (v instanceof Partial) return new Map([['$merge', v.stack.map(keptForm)]])
  if (v instanceof Subst) return new Map([['$subst', `\${${v.optional ? '?' : ''}${v.path.join('.')}}`]])
  if (v instanceof Unresolved) {
    if (v.stack !== undefined) return new Map([['$merge', v.stack.map(keptForm)]])
    // A kept concatenation keeps its resolved pieces twice: `pieces`, each
    // run of known pieces joined (for the next join, as Lightbend flattens),
    // and `weighed`, the same pieces not joined. The model keeps the pieces
    // not joined (its joins are only checked, §8.2), which is `weighed`.
    const pieces = v.weighed ?? v.pieces
    if (pieces !== undefined) return new Map([['$concat', pieces.map(keptForm)]])
    if (v.value !== undefined) return keptForm(v.value)
  }
  if (v instanceof Concat) return new Map([['$concat', v.pieces.map(keptForm)]])
  return new Map([['$other', (v as object).constructor.name]])
}

/** A ts.hocon error as a corpora category (resolution-model §0), or undefined when it is none of them. */
export function errorCategory(e: unknown): string | undefined {
  const msg = e instanceof Error ? e.message : ''
  if (e instanceof ParseError) return 'parse'
  if (e instanceof ResolutionLimitError) return 'ResolutionLimit'
  if (e instanceof NotResolvedError) return 'NotResolved'
  if (e instanceof ResolveError) {
    // ts.hocon raises an undefined substitution, a cycle and a concatenation
    // of mismatched kinds (Lightbend's WrongType) all as a ResolveError. They
    // are told apart by the start of the message: the rest holds the
    // document's own keys (the documents are parsed with no origin).
    if (msg.startsWith('circular substitution: ${')) return 'CycleError'
    if (msg.startsWith('could not resolve substitution: ${')) return 'ResolveError'
    if (msg.startsWith('cannot concatenate ')) return 'TypeError'
  }
  return undefined
}

const errText = (e: unknown): string => (e instanceof Error ? `${e.constructor.name}: ${e.message}` : String(e))

/** The getter probe at a dotted path (docs/fixture-conventions.md "Getter assertions"), string getter first. */
export function probeGetter(config: Config, path: string): Json {
  let s: string
  try {
    s = config.getString(path)
  } catch (e) {
    if (e instanceof NotResolvedError) return new Map([['error', 'NotResolved']])
    if (e instanceof ConfigError && e.message.startsWith('path not found: ')) return new Map([['missing', true]])
    // Lightbend's WrongType: the string getter rejects an object, a list, or
    // a path below a scalar or a list. Any other error fails the check.
    if (e instanceof ConfigError && /^expected scalar at /.test(e.message)) return new Map([['error', 'TypeError']])
    throw e
  }
  const node = config.getValue(path)
  return new Map([['value', node !== undefined && node.kind === 'scalar' ? scalarJson(node.raw, node.valueType) : s]])
}

type Got = { kind: 'value'; config: Config; root?: Val; weight?: number } | { kind: 'error'; error: unknown }

/**
 * The document resolved in one mode, the system environment off: the public
 * result and, under allowUnresolved, the model result with its weight.
 */
function resolveMode(document: string, allowUnresolved: boolean): Got {
  try {
    const parsed = parseStringWithOptions(document, { resolveSubstitutions: false })
    const config = parsed.resolve({ allowUnresolved, useSystemEnvironment: false })
    if (!allowUnresolved) return { kind: 'value', config }
    // The kept form and its weight are the resolver's own result, before
    // conversion to public values (README "keptForm", "keptWeight"): the
    // same frozen tree, resolved with the options Config.resolve passes
    // (Config.resolve has no others for a document with no includes). The
    // weight is the §10.3 weigher the budget charges with.
    const tree = parsed._resObjRoot
    if (tree === undefined) throw new Error('internal: a document parsed unresolved has no tree')
    const resolver = new SubstitutionResolver(tree, {
      env: {},
      baseDir: undefined,
      readFileSync: () => {
        throw new Error('no includes')
      },
      allowUnresolved,
      useSystemEnvironment: false,
    })
    const root = resolver.resolve()
    const weight = (resolver.limits as unknown as { writtenWeight(v: Val): number }).writtenWeight(root)
    return { kind: 'value', config, root, weight }
  } catch (e) {
    return { kind: 'error', error: e }
  }
}

/** The failed checks of one mode. */
function modeFailures(mode: Mode, want: Map<string, Json>, got: Got): Failure[] {
  const check = (what: string) => `${mode} ${what}`
  if (want.get('outcome') === 'error') {
    const category = want.get('category') as string
    if (got.kind === 'value') return [{ check: check('outcome'), kind: 'no-error', detail: `want ${category}, got a value` }]
    const have = errorCategory(got.error)
    return have === category ? [] : [{ check: check('category'), kind: 'wrong-error', detail: `want ${category}, got ${have ?? 'no category'} (${clip(errText(got.error))})` }]
  }
  if (got.kind === 'error') {
    return [{ check: check('outcome'), kind: 'threw', detail: `want a value, got ${errorCategory(got.error) ?? 'no category'} (${clip(errText(got.error))})` }]
  }
  const out: Failure[] = []
  const compare = (what: string, w: Json, read: () => Json): void => {
    let g: Json
    try {
      g = read()
    } catch (e) {
      out.push({ check: check(what), kind: 'threw', detail: `want ${clip(showJson(w))}, got ${clip(errText(e))}` })
      return
    }
    if (showJson(g) !== showJson(w)) out.push({ check: check(what), kind: 'wrong-value', detail: `want ${clip(showJson(w))}, got ${clip(showJson(g))}` })
  }
  if (mode === 'strict') {
    compare('value', want.get('value')!, () => publicJson(got.config.getValue('')!))
    return out
  }
  compare('isResolved', want.get('isResolved')!, () => got.config.isResolved())
  for (const [p, g] of want.get('getters') as Map<string, Json>) compare(`getter ${p}`, g, () => probeGetter(got.config, p))
  compare('keptForm', want.get('keptForm')!, () => keptForm(got.root!))
  compare('keptWeight', want.get('keptWeight')!, () => got.weight!)
  return out
}

/** Per record and mode: a resolve that runs longer fails the record (it is stopped, not waited for). */
export const RECORD_BUDGET_MS = 5_000

/** The failed checks of a record, both modes; a mode past {@link RECORD_BUDGET_MS} is stopped and fails. */
export function recordFailures(record: CorpusRecord, budgetMs = RECORD_BUDGET_MS): Failure[] {
  const out: Failure[] = []
  for (const mode of MODES) {
    let failures: Failure[]
    try {
      // A vm timeout stops even synchronous code, so a record that would run
      // without end fails here instead of hanging the suite. A stopped
      // resolve skips its `finally` blocks, so what runs after it in the same
      // worker may report more failures: the timed-out record is named first.
      failures = runInNewContext('run()', {
        run: () => modeFailures(mode, record[mode], resolveMode(record.document, mode === 'allowUnresolved')),
      }, { timeout: budgetMs }) as Failure[]
    } catch (e) {
      if ((e as { code?: string }).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw e
      failures = [{ check: `${mode} time`, kind: 'timed-out', detail: `stopped after ${budgetMs} ms` }]
    }
    out.push(...failures)
  }
  return out
}
