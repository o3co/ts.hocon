// Copyright 2026 1o1 Co. Ltd.
// SPDX-License-Identifier: Apache-2.0
//
// tests/_helpers/error-category.ts
// The fixture runners' side of tools/error-category.mjs, the one mapping of
// ts.hocon's errors onto xx.hocon's error categories (resolution-model §0):
// the mapping bound to src's error classes, and the category an expected-error
// sidecar names.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CATEGORIES, errorCategory } from '../../tools/error-category.mjs'
import {
  ConfigError,
  NotResolvedError,
  PackageLookupError,
  ParseError,
  ResolutionLimitError,
  ResolveError,
} from '../../src/errors.js'

export { CATEGORIES }

const LIB = { ConfigError, NotResolvedError, PackageLookupError, ParseError, ResolutionLimitError, ResolveError }

/**
 * The §0 category of a ts.hocon error, or undefined when it is none of them.
 * `origins` are the origin descriptions the parses behind `e` were given.
 */
export function categoryOf(e: unknown, origins: readonly string[] = []): string | undefined {
  return errorCategory(e, LIB, origins) as string | undefined
}

/**
 * The category the expected-error sidecar of fixture `id` in `expectedDir`
 * names: the `Category:` line of `<id>.error`, or the `category` of
 * `<id>-expected-error.json`. A missing or unknown category is a fault of the
 * fixture, not a gap of the implementation, so it throws: no known gap can
 * accept it.
 */
export function sidecarCategory(expectedDir: string, id: string): string {
  const legacy = join(expectedDir, `${id}-expected-error.json`)
  let got: unknown
  if (existsSync(legacy)) {
    got = (JSON.parse(readFileSync(legacy, 'utf-8')) as { category?: unknown }).category
  } else {
    const line = readFileSync(join(expectedDir, `${id}.error`), 'utf-8').split('\n')[1] ?? ''
    got = line.startsWith('Category: ') ? line.slice('Category: '.length) : undefined
  }
  if (typeof got !== 'string' || !CATEGORIES.includes(got)) {
    throw new Error(`${id}: the sidecar names no error category (${String(got)}) — a fault of the fixture`)
  }
  return got
}
