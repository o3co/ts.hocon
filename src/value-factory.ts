// src/value-factory.ts
// Copyright 2026 1o1 Co. Ltd.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0

import { Config } from './config.js'
import { ConfigError } from './errors.js'
import { MAX_VALUE_DEPTH } from './internal/depth.js'
import type { HoconValue } from './value.js'

/**
 * Constructs a resolved Config from a plain JS/TS object. Keys are treated as
 * plain keys (NOT path expressions — "a.b" produces a top-level key literally
 * named "a.b", not nested a → b). Values are coerced per E12 § "Value factories":
 *
 *   string          → scalar/string
 *   number (finite) → scalar/number (integer or float as-is; NaN/Infinity error)
 *   boolean         → scalar/boolean
 *   null            → scalar/null
 *   Array<unknown>  → array (elements recursively coerced)
 *   Record<string,unknown> → object (values recursively coerced)
 *   bigint          → scalar/number, digits kept verbatim (out of int64 = error)
 *   undefined / function / symbol → ConfigError
 *
 * A `bigint` is how a caller (or a format adapter) hands over an integer that a
 * JS `number` cannot hold exactly: its digits are kept verbatim in the value's
 * raw text, so `getString` returns them intact, while `getNumber` / `toObject`
 * apply the JS number model as they do for any other value. Integers outside
 * the int64 range are rejected (spec F0.5).
 *
 * originDescription (optional) provides a source name for error messages.
 * E12 decision 13.
 */
export function fromMap(values: Record<string, unknown>, originDescription?: string): Config {
  const root: HoconValue & { kind: 'object' } = { kind: 'object', fields: coerceRoot(values) }
  return Config._fromResolvedValue(root, { originDescription })
}

/**
 * Returns a resolved Config with no keys. Equivalent to fromMap({}).
 * originDescription (optional) labels the source in error messages.
 * E12 decision 13.
 */
export function empty(originDescription?: string): Config {
  const root: HoconValue & { kind: 'object' } = { kind: 'object', fields: new Map() }
  return Config._fromResolvedValue(root, { originDescription })
}

// ─── internal coercion helpers ────────────────────────────────────────────────

/** HOCON integers are int64-wide (spec F0.5); past these bounds is an error. */
const INT64_MAX = 9223372036854775807n
const INT64_MIN = -9223372036854775808n

/** Where a value sits, as a chain shared by its children: made into text only for an error. */
type At = { readonly up: At; readonly seg: string | number } | undefined

function pathText(at: At): string {
  const segs: Array<string | number> = []
  for (let n = at; n !== undefined; n = n.up) segs.push(n.seg)
  let out = ''
  for (const seg of segs.reverse()) out += typeof seg === 'number' ? `[${seg}]` : out ? `.${seg}` : seg
  return out
}

/**
 * The root object's fields, coerced. Iterative (an explicit stack, children
 * first), so the outcome does not depend on the caller's stack; nesting is
 * bounded by MAX_VALUE_DEPTH levels of objects and lists, the root included,
 * as a resolved value is, which also stops a cyclic input.
 */
function coerceRoot(values: Record<string, unknown>): Map<string, HoconValue> {
  type Todo =
    | { readonly v: unknown; readonly at: At; readonly depth: number }
    | { readonly list: number }
    | { readonly keys: readonly string[] }
  const done: HoconValue[] = []
  // The root is read as an object whatever it is (its own entries, depth 1).
  const rootEntries = Object.entries(values)
  const todo: Todo[] = [{ keys: rootEntries.map(([k]) => k) }]
  for (let i = rootEntries.length - 1; i >= 0; i--) {
    todo.push({ v: rootEntries[i]![1], at: { up: undefined, seg: rootEntries[i]![0] }, depth: 2 })
  }
  while (todo.length > 0) {
    const x = todo.pop()!
    if ('list' in x) {
      done.push({ kind: 'array', items: done.splice(done.length - x.list) })
      continue
    }
    if ('keys' in x) {
      const vals = done.splice(done.length - x.keys.length)
      done.push({ kind: 'object', fields: new Map(x.keys.map((k, i) => [k, vals[i]!])) })
      continue
    }
    const { v, at, depth } = x
    if (typeof v !== 'object' || v === null) {
      done.push(coerceValue(v, pathText(at)))
      continue
    }
    if (depth > MAX_VALUE_DEPTH) {
      throw new ConfigError(
        `fromMap: value nested too deeply: more than ${MAX_VALUE_DEPTH} levels of objects and lists, ` +
          `or contains a cycle, at path "${pathText(at)}"`,
        pathText(at),
      )
    }
    if (Array.isArray(v)) {
      todo.push({ list: v.length })
      for (let i = v.length - 1; i >= 0; i--) todo.push({ v: v[i], at: { up: at, seg: i }, depth: depth + 1 })
      continue
    }
    const entries = Object.entries(v as Record<string, unknown>)
    todo.push({ keys: entries.map(([k]) => k) })
    for (let i = entries.length - 1; i >= 0; i--) {
      todo.push({ v: entries[i]![1], at: { up: at, seg: entries[i]![0] }, depth: depth + 1 })
    }
  }
  return (done[0] as HoconValue & { kind: 'object' }).fields
}

/** A scalar (any value but an object or a list), coerced. */
function coerceValue(v: unknown, atPath: string): HoconValue {
  if (v === null) {
    return { kind: 'scalar', raw: 'null', valueType: 'null' }
  }
  if (v === undefined) {
    throw new ConfigError(
      `fromMap: undefined is not a valid HOCON value at path "${atPath}"`,
      atPath,
    )
  }
  switch (typeof v) {
    case 'string':
      return { kind: 'scalar', raw: v, valueType: 'string' }
    case 'number': {
      if (Number.isNaN(v) || !Number.isFinite(v)) {
        throw new ConfigError(
          `fromMap: ${v} is not representable in HOCON (NaN/Infinity not allowed) at path "${atPath}"`,
          atPath,
        )
      }
      // `String(-0)` is "0", which loses a sign the source carried and the core
      // parser keeps (`z = -0` reads back as "-0"). Negative zero is a real
      // IEEE-754 value; adapters should not quietly normalize it away.
      return { kind: 'scalar', raw: Object.is(v, -0) ? '-0' : String(v), valueType: 'number' }
    }
    case 'boolean':
      return { kind: 'scalar', raw: v ? 'true' : 'false', valueType: 'boolean' }
    case 'bigint': {
      // F0.5: integers map to int64, and overflowing it is an error. A bigint
      // is how a format adapter carries an integer literal that a JS `number`
      // cannot hold exactly — decoding such a literal into a number and
      // rounding it is precisely the forbidden case — so its digits go into
      // the scalar's raw text verbatim. Getters still apply the JS number
      // model, exactly as they do for the same literal in HOCON source text.
      if (v > INT64_MAX || v < INT64_MIN) {
        throw new ConfigError(
          `fromMap: integer ${v} is out of int64 range (HOCON integers are int64; spec F0.5) at path "${atPath}"`,
          atPath,
        )
      }
      return { kind: 'scalar', raw: String(v), valueType: 'number' }
    }
    default:
      throw new ConfigError(
        `fromMap: unsupported value type "${typeof v}" at path "${atPath}"`,
        atPath,
      )
  }
}
