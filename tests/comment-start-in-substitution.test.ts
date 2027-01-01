// `//` outside quotes starts a comment inside ${...} too, so nothing closes the
// substitution (o3co/xx.hocon#200). Every row is Lightbend 1.4.10's.
import { describe, expect, it } from 'vitest'
import { parse, ParseError } from '../src/index.js'

describe('a comment start inside ${...}', () => {
  it.each([
    'x//y',
    '?x//y',
    '?x // y',
    '//x',
    '?//x',
    '? //x',
    'x//',
    '?x.//y',
    '?x. //y',
    '?x.y//',
    '?"x"//y',
    '?x//"y"',
    '?x///y',
    '?1//2',
    '?x[]//',
    '?x//[]',
    '?x//y\n',
  ])('${%s} is a parse error', (body) => {
    expect(() => parse('a = ${' + body + '}')).toThrow(ParseError)
  })

  it.each([
    ['?"x//y"', 2] as const,
    ['?x/"/"y', 2] as const,
    ['?x"/"/y', 2] as const,
    ['?x/y', 3] as const,
    ['?x/ /y', 4] as const,
  ])('${%s} starts no comment', (body, want) => {
    const doc = '"x//y" = 2\n"x/y" = 3\n"x/ /y" = 4\n'
    expect(parse(doc + 'a = ${' + body + '}').getNumber('a')).toBe(want)
  })
})
