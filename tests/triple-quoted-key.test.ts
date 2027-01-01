// A triple-quoted string may stand where a quoted one may outside a value: as a
// key and as an include path (o3co/xx.hocon#207). The rows are Lightbend 1.4.10's.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse, parseFile, ParseError } from '../src/index.js'

describe('a triple-quoted string outside a value', () => {
  it.each<[string, unknown]>([
    ['"""a""" = 1', { 'a': 1 }],
    ['x."""a.b""".c = 1', { 'x': { 'a.b': { 'c': 1 } } }],
    ['"""a""" b = 1', { 'a b': 1 }],
    ['b """a""" = 1', { 'b a': 1 }],
    ['"""a""" . b = 1', { 'a ': { ' b': 1 } }],
    ['x . """a""" = 1', { 'x ': { ' a': 1 } }],
    ['"""a\nb""" = 1', { 'a\nb': 1 }],
    ['"""a\\nb""" = 1', { 'a\\nb': 1 }],
    ['"""""" = 1', { '': 1 }],
    ['"""a"""" = 1', { 'a"': 1 }],
    ['"""a"""\n{x = 1}', { 'a': { 'x': 1 } }],
    ['"""a""" += 1', { 'a': [1] }],
    ['{"""a""":1}', { 'a': 1 }],
    ['"""include""" = 1', { 'include': 1 }],
    ['"""include""".a = 1', { 'include': { 'a': 1 } }],
  ])('%j is %j', (doc, want) => {
    expect(parse(doc).toObject()).toEqual(want)
  })

  it.each([
    '"""a"""',
    '"""a = 1',
    '."""a""" = 1',
    '"""a""". = 1',
    '"""include""" "x.conf"',
  ])('%j is a parse error', (doc) => {
    expect(() => parse(doc)).toThrow(ParseError)
  })

  it.each([
    'include """x.conf"""',
    'include"""x.conf"""',
    'include required("""x.conf""")',
    '{ include """x.conf""" }',
    'include """no-such.conf"""\na = 1',
    'include file("""no-such.conf""")\na = 1',
  ])('%j includes the file', (doc) => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-triple-quoted-key-'))
    try {
      writeFileSync(join(dir, 'x.conf'), 'a = 1\n')
      writeFileSync(join(dir, 'main.conf'), doc)
      expect(parseFile(join(dir, 'main.conf')).toObject()).toEqual({ a: 1 })
    } finally {
      rmSync(dir, { recursive: true })
    }
  })

  it('include package(...) takes one for both of its arguments', () => {
    const error = (doc: string): unknown => {
      try {
        return parse(doc).toObject()
      } catch (e) {
        return String(e)
      }
    }
    expect(error('include package("""p""", """x.conf""")')).toBe(error('include package("p", "x.conf")'))
  })
})
