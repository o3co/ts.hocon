// src/render-hocon.ts
// Copyright 2026 1o1 Co. Ltd.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0

// E18 HOCON emitter — port of go.hocon's render_hocon.go (v1.11.0).
// See `Config.renderHocon` in config.ts for the public contract.

import { ConfigError } from './errors.js'
import type { HoconValue } from './value.js'

/**
 * Renders a resolved, data-only HoconValue object tree as HOCON text.
 *
 * The output round-trips: parsing it back yields the same value tree. That is
 * the correctness contract, not byte-for-byte formatting — a scalar is quoted
 * whenever leaving it bare would re-parse as a different type (a string
 * `"8080"` becomes `"8080"`, not `8080`), and left bare only when it provably
 * cannot.
 *
 * The root object's fields are emitted without enclosing braces, nested
 * objects as `key { … }`, arrays as newline-separated `[ … ]`, indented two
 * spaces. Source comments are not represented — a value tree does not carry
 * them.
 */
export function renderHoconFromRoot(root: HoconValue & { kind: 'object' }): string {
  // Iterative: an explicit stack of pieces still to write, in order (the
  // next on top), so a deep value does not nest the engine's stack.
  const out: string[] = []
  const todo: Piece[] = [{ body: root, depth: 0 }]
  while (todo.length > 0) {
    const p = todo.pop()!
    if (typeof p === 'string') out.push(p)
    else if ('body' in p) pushAll(todo, objectBody(p.body, p.depth))
    else pushAll(todo, value(p.value, p.depth))
  }
  return out.join('')
}

/** Text, an object's fields, or one value, each at an indent depth. */
type Piece =
  | string
  | { readonly body: HoconValue & { kind: 'object' }; readonly depth: number }
  | { readonly value: HoconValue; readonly depth: number }

/** Push `pieces` so that the first is written first. */
function pushAll(todo: Piece[], pieces: readonly Piece[]): void {
  for (let i = pieces.length - 1; i >= 0; i--) todo.push(pieces[i]!)
}

function objectBody(o: HoconValue & { kind: 'object' }, depth: number): Piece[] {
  const indent = '  '.repeat(depth)
  const out: Piece[] = []
  for (const [k, v] of o.fields) {
    out.push(indent, renderKey(k))
    if (v.kind === 'object') {
      if (v.fields.size === 0) out.push(' {}\n')
      else out.push(' {\n', { body: v, depth: depth + 1 }, `${indent}}\n`)
    } else {
      out.push(' = ', { value: v, depth }, '\n')
    }
  }
  return out
}

function value(v: HoconValue, depth: number): Piece[] {
  switch (v.kind) {
    case 'object':
      if (v.fields.size === 0) return ['{}']
      return ['{\n', { body: v, depth: depth + 1 }, `${'  '.repeat(depth)}}`]
    case 'array': {
      if (v.items.length === 0) return ['[]']
      const inner = '  '.repeat(depth + 1)
      const out: Piece[] = ['[\n']
      for (const e of v.items) out.push(inner, { value: e, depth: depth + 1 }, '\n')
      out.push(`${'  '.repeat(depth)}]`)
      return out
    }
    case 'scalar':
      return [renderScalar(v)]
    default:
      // Unreachable for a well-formed HoconValue; a placeholder masquerading
      // as one (allowUnresolved leftovers) has no `kind` and lands here.
      throw new ConfigError(
        'renderHocon: unrenderable value (config must be resolved data)',
        '',
      )
  }
}

function renderScalar(s: HoconValue & { kind: 'scalar' }): string {
  switch (s.valueType) {
    case 'null':
      return 'null'
    case 'boolean':
    case 'number':
      // raw already holds the canonical textual form; both re-parse to their
      // own type, so they are emitted bare.
      return s.raw
    case 'string':
      return renderString(s.raw)
  }
}

/**
 * Matches a key that is unambiguous unquoted: no dot (which would nest), no
 * whitespace, no forbidden character.
 */
const SAFE_UNQUOTED_KEY = /^[A-Za-z0-9_-]+$/

function renderKey(k: string): string {
  // A key that cannot be bare always takes the escaped double-quoted form
  // (E18 decision 3, "the JSON-quoted form"), never triple quotes: a key
  // containing LF renders as `"multi\nline key"` (rt11).
  // `include` is reserved unquoted at the start of a key (S12.5/S14a) — the
  // parser (and Lightbend: "include keyword is not followed by a quoted
  // string") rejects `include = 1`, so the key must be quoted to round-trip.
  if (k === 'include') return escapedString(k)
  return SAFE_UNQUOTED_KEY.test(k) ? k : escapedString(k)
}

/**
 * Matches a string value that cannot be misread as another type: an
 * identifier that is not a boolean/null keyword and not numeric. Any other
 * string is quoted, which always round-trips.
 */
const SAFE_BARE_STRING = /^[A-Za-z][A-Za-z0-9_-]*$/

const STRING_KEYWORDS = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off'])

function renderString(s: string): string {
  return SAFE_BARE_STRING.test(s) && !STRING_KEYWORDS.has(s.toLowerCase()) ? s : quoteString(s)
}

function quoteString(s: string): string {
  // A string containing newlines is triple-quoted when that is unambiguous
  // and lossless: no embedded `"""`, no trailing `"`, and no C0 control
  // other than LF and TAB (E18 decision 5). Raw controls are valid inside
  // triple quotes (S9.1; this lexer preserves CR verbatim — Lightbend probe
  // 2026-08-19), but an invisible one is ambiguous to readers and editors, so
  // such strings take the escaped double-quoted form below.
  if (s.includes('\n') && !hasControlOtherThanLfTab(s) && !s.includes('"""') && !s.endsWith('"')) {
    return `"""${s}"""`
  }
  return escapedString(s)
}

/** The escaped double-quoted form (JSON string syntax, E18 decision 5). */
function escapedString(s: string): string {
  let b = '"'
  for (const ch of s) {
    switch (ch) {
      case '"':
        b += '\\"'
        break
      case '\\':
        b += '\\\\'
        break
      case '\n':
        b += '\\n'
        break
      case '\r':
        b += '\\r'
        break
      case '\t':
        b += '\\t'
        break
      case '\b':
        b += '\\b'
        break
      case '\f':
        b += '\\f'
        break
      default: {
        // S1.2.4: a raw C0 control inside quotes is a parse error, so every
        // other one is written as \u00xx (lowercase, as Lightbend's renderer
        // does). DEL and C1 are legal and stay verbatim.
        const code = ch.charCodeAt(0)
        b += code < 0x20 ? `\\u${code.toString(16).padStart(4, '0')}` : ch
      }
    }
  }
  return b + '"'
}

/** Whether `s` holds a C0 control (U+0000–U+001F) other than LF and TAB. */
function hasControlOtherThanLfTab(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code < 0x20 && code !== 0x0a && code !== 0x09) return true
  }
  return false
}
