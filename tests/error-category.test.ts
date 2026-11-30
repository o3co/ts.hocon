// Copyright 2026 1o1 Co. Ltd.
// SPDX-License-Identifier: Apache-2.0
//
// tools/error-category.mjs, the one mapping of ts.hocon's errors onto xx.hocon's
// error categories (resolution-model §0), on the errors ts.hocon raises: each
// category, and errors that match none.

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError, NotResolvedError, PackageLookupError, ParseError, ResolutionLimitError, ResolveError } from '../src/errors.js'
import { parse, parseFile } from '../src/index.js'
import { CATEGORIES, categoryOf, sidecarCategory } from './_helpers/error-category.js'

const thrown = (f: () => unknown): unknown => {
  try {
    f()
  } catch (e) {
    return e
  }
  throw new Error('did not throw')
}
const resolveErr = (src: string) => thrown(() => parse(src))

describe('categoryOf', () => {
  it.each([
    ['syntax', thrown(() => parse('a = {')), 'ParseError'],
    ['undefined substitution', resolveErr('a = ${missing}'), 'ResolveError'],
    ['cycle', resolveErr('a = ${b}\nb = ${a}'), 'CycleError'],
    ['concatenation of kinds', resolveErr('a = [1]\nb = ${a} x'), 'TypeError'],
    ['array at file root', thrown(() => parse('[1, 2]')), 'TypeError'],
    ['getter, another type', thrown(() => parse('a = {}').getString('a')), 'TypeError'],
    ['getter, unresolved', new NotResolvedError('a'), 'NotResolved'],
    ['resolution limit', new ResolutionLimitError('resolution limit exceeded after a cycle break', '', 0, 0), 'ResolutionLimit'],
    ['missing required include', resolveErr('include required("nope-xx153.conf")'), 'ParseError'],
    ['package lookup', new PackageLookupError('module not found', 'p', 'f', 0, 0), 'ParseError'],
    ['after an origin description', new ResolveError('in.conf: could not resolve substitution: ${a}', 'a', 1, 1), 'ResolveError'],
    ['after an origin with `: ` in it', new ResolveError('svc: app.conf: circular substitution: ${a} is part of a cycle', 'a', 1, 1), 'CycleError'],
    ['a top-level file that is not there', thrown(() => parseFile('/nonexistent/xx153.conf')), 'ParseError'],
  ])('%s', (_, e, want) => {
    expect(categoryOf(e)).toBe(want)
  })

  it.each([
    ['getter, missing path', thrown(() => parse('a = 1').getString('b'))],
    ['getter, a null value (Lightbend Null, a Missing)', thrown(() => parse('a = null').getString('a'))],
    ['an internal error', new ResolveError('internal: circular substitution: ${a}', '', 0, 0)],
    ['an internal parse error', new ParseError('internal: subst token missing payload', 1, 1)],
    ['another ResolveError', new ResolveError('something else', '', 0, 0)],
    ['another ConfigError', new ConfigError('something else', '')],
    ['not a ts.hocon error', new Error('could not resolve substitution: ${a}')],
    ['not an Error', 'circular substitution: ${a}'],
  ])('%s has no category', (_, e) => {
    expect(categoryOf(e)).toBeUndefined()
  })

  it('names the six categories of resolution-model §0', () => {
    expect([...CATEGORIES].sort()).toEqual(['CycleError', 'NotResolved', 'ParseError', 'ResolutionLimit', 'ResolveError', 'TypeError'])
  })
})

describe('sidecarCategory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-hocon-category-'))
  writeFileSync(join(dir, 'a.error'), 'Exception class: X\nCategory: CycleError\nMessage: m\n')
  writeFileSync(join(dir, 'b-expected-error.json'), '{"error":true,"category":"ParseError"}')
  writeFileSync(join(dir, 'c.error'), 'Exception class: X\nMessage: m\n')
  writeFileSync(join(dir, 'd.error'), 'Exception class: X\nCategory: Overflow\nMessage: m\n')
  writeFileSync(join(dir, 'e-expected-error.json'), '{"error":true}')

  it('reads the Category line of an .error and the category of a legacy JSON', () => {
    expect(sidecarCategory(dir, 'a')).toBe('CycleError')
    expect(sidecarCategory(dir, 'b')).toBe('ParseError')
  })

  it.each(['c', 'd', 'e'])('%s: a missing or unknown category is a fault of the fixture', id => {
    expect(() => sidecarCategory(dir, id)).toThrow(/names no error category/)
  })
})
