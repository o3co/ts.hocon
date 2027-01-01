// Whitespace next to a dot inside ${...} is part of the path element it
// touches, as in a key; only what follows the `${` and precedes the `}` is not
// (o3co/xx.hocon#199). Every row is Lightbend 1.4.10's.
import { describe, expect, it } from 'vitest'
import { parse, ParseError } from '../src/index.js'

const DOC =
  'a = {b = 1, " b" = 2, "b " = 3, " -b" = 4, " " = {b = 5}, " b c" = 6}\n' +
  '"a " = {b = 7, " b" = 8}\n' +
  '"a\\t" = {b = 9}\n' +
  '"a\\u00a0" = {b = 10}\n'

describe('whitespace next to a dot inside ${...}', () => {
  it.each([
    ['a. b', 2] as const,
    ['a .b', 7] as const,
    ['a . b', 8] as const,
    ['"a". b', 2] as const,
    ['a. "b"', 2] as const,
    ['"a" .b', 7] as const,
    [' a.b ', 1] as const,
    [' a . b ', 8] as const,
    ['a\t.b', 9] as const,
    ['a\u00a0.b', 10] as const,
    ['a. -b', 4] as const,
    ['a. .b', 5] as const,
    ['a. b c', 6] as const,
    ['a. b []', 2] as const,
    ['a . b[]', 8] as const,
  ])('${%s} = %i', (body, want) => {
    expect(parse(DOC + 'r = ${' + body + '}').getNumber('r')).toBe(want)
  })

  it.each(['a  .b', 'a. b.c', 'a. . b'])('${?%s} finds nothing', (body) => {
    expect(parse(DOC + 'r = ${?' + body + '}').has('r')).toBe(false)
  })

  it.each(['a. ', 'a .', ' .a', '. a', 'a . ', 'a. []', 'a.. b'])('${?%s} is a parse error', (body) => {
    expect(() => parse(DOC + 'r = ${?' + body + '}')).toThrow(ParseError)
  })

  it.each(['a . b', 'a .b', 'a. b', '"a" . b', 'a b . c d', 'a\t.b'])(
    'the key `%s` and the reference written the same way meet',
    (path) => {
      expect(parse(path + ' = 1\nr = ${' + path + '}').getNumber('r')).toBe(1)
    },
  )
})
