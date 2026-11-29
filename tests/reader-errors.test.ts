// Error paths of the document readers. Their messages are user-visible (and
// pinned unchanged by the old-vs-new differential of #251), so each is held
// here in full, with its class.

import { describe, expect, it } from 'vitest'
import { parseJson5 } from '../src/adapters/json5.js'
import { parseJsonc } from '../src/adapters/jsonc.js'
import { parseYaml } from '../src/adapters/yaml.js'
import { ConfigError, ParseError } from '../src/errors.js'
import { parse } from '../src/index.js'

/** The error `fn` throws (or the test fails). */
const thrown = (fn: () => unknown): Error => {
  try {
    fn()
  } catch (e) {
    return e as Error
  }
  throw new Error('expected an error')
}

describe('HOCON parse errors', () => {
  it.each([
    ['a { b = 1', 'expected }'],
    ['a ]', 'unexpected token after key: rbracket'],
    ['include', 'expected include path, got eof'],
    ['include file("x") y', 'unexpected token after include path: unquoted "y"'],
    ['include package(1, "f")', 'include package: expected quoted identifier as first argument'],
  ])('%j', (src, message) => {
    const e = thrown(() => parse(src, { env: {} }))
    expect(e).toBeInstanceOf(ParseError)
    expect(e.message).toBe(message)
  })
})

describe('JSON5 errors', () => {
  it.each([
    ['{"a": 1', "json5: document: line 1 col 8: unterminated object, expected ',' or '}'"],
    ['{', "json5: document: line 1 col 2: unterminated object, expected '}'"],
    ['{"a": [', "json5: document: line 1 col 8: unterminated array, expected ']'"],
    ['{"a": "\\u12', 'json5: document: line 1 col 10: truncated \\u escape'],
    ['{"a": "\\', 'json5: document: line 1 col 9: unterminated escape sequence'],
    ['{"a": "\\x4', 'json5: document: line 1 col 10: truncated \\x escape'],
    ['{"a": "\\xZZ"}', 'json5: document: line 1 col 10: invalid \\x escape'],
    ['null', 'json5: document: document root is null, but a config root must be an object (spec F0.3)'],
  ])('%j', (src, message) => {
    const e = thrown(() => parseJson5(src))
    expect(e).toBeInstanceOf(ConfigError)
    expect(e.message).toBe(message)
  })
  it('a signed exponent', () => {
    expect(parseJson5('{"a": 1e+2, "b": 1e-2}').getNumber('a')).toBe(100)
  })
})

describe('JSONC errors', () => {
  it.each([
    ['{"a": 1 /* open', 'jsonc: unterminated block comment'],
    ['{"a": "open', 'jsonc: unterminated string literal'],
  ])('%j', (src, message) => {
    const e = thrown(() => parseJsonc(src))
    expect(e).toBeInstanceOf(ConfigError)
    expect(e.message).toBe(message)
  })
})

describe('YAML errors', () => {
  it("a syntax error is a ConfigError with the library's message", () => {
    const e = thrown(() => parseYaml('a: [1, 2'))
    expect(e).toBeInstanceOf(ConfigError)
    expect(e.message).toBe('yaml: Flow sequence in block collection must be sufficiently indented and end with a ] at line 1, column 9:\n\na: [1, 2\n        ^\n')
  })
})
