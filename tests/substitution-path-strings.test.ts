// What a path inside ${...} may be made of (o3co/xx.hocon#204): an unquoted element
// may start with `-`, as in a key, and `"""` opens a triple-quoted string, as
// anywhere else. Every row is Lightbend 1.4.10's.
import { describe, expect, it } from 'vitest'
import { parse, ParseError } from '../src/index.js'

describe('a path inside ${...}', () => {
  it.each([
    ['-b = 1', '-b'],
    ['- = 1', '-'],
    ['--b = 1', '--b'],
    ['a.-b = 1', 'a.-b'],
    ['a.-b = 1', '?a.-b'],
    ['-b.c = 1', '-b.c'],
    ['-.b = 1', '-.b'],
    ['a.- = 1', 'a.-'],
    ['"- b" = 1', '- b'],
    ['-b = 1', '-"b"'],
    ['-b = 1', '"-b"'],
    ['-/b = 1', '-/b'],
    ['-1b = 1', '-1b'],
  ])('an unquoted element that starts with `-`: %j found by ${%s}', (doc, body) => {
    expect(parse(doc + '\nr = ${' + body + '}').getNumber('r')).toBe(1)
  })

  it.each([
    ['q = 1', '"""q"""'],
    ['"q\\"\\"" = 1', '?"""q"""""'],
    ['"\\"" = 1', '"""""""'],
    ['"" = 1', '""""""'],
    ['"a\\\\nb" = 1', '"""a\\nb"""'],
    ['"a\\nb" = 1', '"""a\nb"""'],
    ['"a\\r\\nb" = 1', '"""a\r\nb"""'],
    ['"a\\tb" = 1', '"""a\tb"""'],
    ['"a.b" = 1', '"""a.b"""'],
    ['a.b.c = 1', 'a."""b""".c'],
    ['ab = 1', '"""a"""b'],
    ['ab = 1', 'a"""b"""'],
    ['"a b" = 1', '"""a""" """b"""'],
    ['ab = 1', '"a""""b"""'],
    ['ab = 1', '"a""b"'],
    ['"}" = 1', '"""}"""'],
    ['"x//y" = 1', '"""x//y"""'],
    ['"${a}" = 1', '"""${a}"""'],
  ])('a triple-quoted string: %j found by ${%j}', (doc, body) => {
    expect(parse(doc + '\nr = ${' + body + '}').getNumber('r')).toBe(1)
  })

  it.each([
    '?""""',
    '?"""a"',
    '?"""a""',
    '?"""a',
    '?"""a""""b"',
    '?"""a"""\n',
    '?\n"""a"""',
    '?"""a"""//b',
    '?-//b',
    '?-.',
    '?-..b',
    '?-b.',
  ])('${%j} is a parse error', (body) => {
    expect(() => parse('r = ${' + body + '}')).toThrow(ParseError)
  })

  it('a position after a newline in a triple-quoted string is on its own line', () => {
    for (const [doc, line, col] of [
      ['r = ${"""a\nb""".?}', 2, 6],
      ['r = ${"""a\nb"""}\n}', 3, 1],
    ] as const) {
      expect(() => parse(doc)).toThrow(expect.objectContaining({ line, col }))
    }
  })
})
