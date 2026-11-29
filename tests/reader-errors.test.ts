// Error paths of the document readers (their messages are user-visible and
// pinned by the old-vs-new differential of #251; these keep them covered).

import { describe, expect, it } from 'vitest'
import { parseJson5 } from '../src/adapters/json5.js'
import { parseJsonc } from '../src/adapters/jsonc.js'
import { parseYaml } from '../src/adapters/yaml.js'
import { ConfigError, ParseError } from '../src/errors.js'
import { parse } from '../src/index.js'
import { yamlNesting } from '../src/internal/yaml-depth.js'

describe('HOCON parse errors', () => {
  it.each([
    ['a { b = 1', /expected }/],
    ['a ]', /unexpected token after key: rbracket/],
    ['include', /expected include path|include/],
    ['include file("x") y', /unexpected token after include path: unquoted "y"/],
    ['include package(1, "f")', /include package: expected quoted identifier as first argument/],
  ])('%j', (src, message) => {
    expect(() => parse(src, { env: {} })).toThrow(ParseError)
    expect(() => parse(src, { env: {} })).toThrow(message)
  })
})

describe('JSON5 errors', () => {
  it.each([
    ['{"a": 1', /unterminated object|expected ','/],
    ['{', /unterminated object, expected '}'/],
    ['{"a": [', /unterminated array, expected ']'/],
    ['{"a": "\\u12', /truncated \\u escape/],
    ['{"a": "\\', /unterminated/],
    ['{"a": "\\x4', /truncated \\x escape/],
    ['{"a": "\\xZZ"}', /invalid \\x escape/],
  ])('%j', (src, message) => {
    expect(() => parseJson5(src)).toThrow(ConfigError)
    expect(() => parseJson5(src)).toThrow(message)
  })
  it('a signed exponent and a null root', () => {
    expect(parseJson5('{"a": 1e+2, "b": 1e-2}').getNumber('a')).toBe(100)
    expect(() => parseJson5('null')).toThrow(/document root is null/)
  })
})

describe('JSONC errors', () => {
  it.each([
    ['{"a": 1 /* open', /unterminated block comment/],
    ['{"a": "open', /unterminated string literal/],
  ])('%j', (src, message) => {
    expect(() => parseJsonc(src)).toThrow(ConfigError)
    expect(() => parseJsonc(src)).toThrow(message)
  })
})

describe('YAML errors', () => {
  it('a syntax error is a ConfigError with the library\'s message', () => {
    expect(() => parseYaml('a: [1, 2')).toThrow(ConfigError)
  })
  it('a verbatim tag with a malformed escape counts as a !!pairs (it might be one)', () => {
    expect(yamlNesting('!<%zz> [b]')).toBe(2)
  })
})
