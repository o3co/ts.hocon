/**
 * Where an include ends: each `(` is closed, and a newline, `,`, `}` or the end
 * of the document follows (xx.hocon#129). Lightbend 1.4.10 agrees on every row
 * except the `package(...)` ones, which it does not have.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ParseError, parseFile } from '../src/index.js'

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ts-include-end-'))
  writeFileSync(join(dir, 'x.conf'), 'a = 1\n')
})
afterAll(() => rmSync(dir, { recursive: true }))

function load(src: string): unknown {
  const file = join(dir, 'main.conf')
  writeFileSync(file, src)
  return parseFile(file).toObject()
}

describe('where an include ends', () => {
  it.each([
    'include required("x.conf"',
    'include required("x.conf"\nb = 2',
    'include required(file("x.conf")',
    'include file("x.conf"\nb = 2',
    'o { include required("x.conf" }',
    'include required("x.conf"))',
    'include file("x.conf"))\nb = 2',
    'include required("x.conf") )',
    'include required("x.conf")x',
    'include "x.conf" b = 2',
    'include "x.conf"b = 2',
    '{ include "x.conf" b = 2 }',
    'include "x.conf" include "x.conf"',
    'include required("x.conf") b = 2',
    'include file("x.conf") b = 2',
    'include required(file("x.conf")) b = 2',
    'include file "x.conf"',
    'include file(("x.conf"))',
    'include file())("x.conf"',
    'include package("p", "x.conf"',
    'include package("p", "x.conf"))',
    'include package("p", "x.conf") b = 2',
    'include required(package("p", "x.conf")',
    'include required(package("p", "x.conf")) b = 2',
  ])('%j is a parse error', src => {
    expect(() => load(src)).toThrow(ParseError)
  })

  it.each([
    ['include required("x.conf"\nb = 2', 1, 26],
    ['include required("x.conf"))', 1, 27],
    ['include "x.conf" b = 2', 1, 18],
    ['include\nfile("x.conf")x', 2, 14],
  ])('%j: the error is where the include should have ended', (src, line, col) => {
    expect(() => load(src)).toThrow(expect.objectContaining({ line, col }))
  })

  it.each([
    ['include "x.conf", b = 2', {"a":1,"b":2}],
    ['include "x.conf"\nb = 2', {"a":1,"b":2}],
    ['include "x.conf" # c\nb = 2', {"a":1,"b":2}],
    ['{ include "x.conf" }', {"a":1}],
    ['o { include "x.conf" }', {"o":{"a":1}}],
    ['include required( "x.conf" )', {"a":1}],
    ['include file("missing.conf"), b = 2', {"b":2}],
    ['include file("missing.conf")\nb = 2', {"b":2}],
  ])('%j loads', (src, want) => {
    expect(load(src)).toEqual(want)
  })
})
