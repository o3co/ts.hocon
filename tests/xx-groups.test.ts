// tests/xx-groups.test.ts
//
// The xx.hocon fixture groups that have no test file of their own: every
// fixture in each runs against its sidecar (tests/_helpers/fixture-group.ts),
// read with parseFile and an empty environment. `*-inner.conf` files are
// include targets.
//
// And the inventory: every directory `make testdata` fetches into
// testdata/hocon/ is run by a test file here or is listed as not run, with the
// reason. A group xx.hocon adds fails until it is one or the other, so a new
// group cannot go unread.

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseFile } from '../src/index.js'
import { HOCON_DIR, listFixtures, runFixtureGroup, sidecarFailures } from './_helpers/fixture-group.js'

const GENERIC_GROUPS = [
  'include-env-fallback',
  'leading-zero-value',
  'subst-optional-element',
  'triple-quoted',
  'unicode-escape',
  'whitespace-predicate',
  // From an xx.hocon PR that is merged after this one (o3co/xx.hocon#196): run
  // once it is fetched. Then move it up into the list.
  ...['include-end'].filter(g => existsSync(join(HOCON_DIR, g))),
]

for (const group of GENERIC_GROUPS) {
  describe(`${group}/ fixtures`, () => {
    runFixtureGroup({
      group,
      fixtures: listFixtures(group, { skipFile: file => file.endsWith('-inner.conf') }),
      check: f => sidecarFailures(f, () => parseFile(f.path, { env: {} }).toObject()),
    })
  })
}

// Each fetched group and the test file that runs it.
const RUN_BY: Record<string, string> = {
  'array-root': 'conformance/array-root.test.ts',
  'byte-single-letter': 'conformance/byte-single-letter.test.ts',
  'concat-errors': 'concat-errors.test.ts',
  'deferred-resolution': 'deferred-resolution-fixtures.test.ts',
  'empty-file': 'conformance/empty-file.test.ts',
  'env-var-list': 'env-var-list.test.ts',
  'include-optional-prior': 'resolution-window-fixtures.test.ts',
  'include-package': 'conformance/include-package.test.ts',
  'include-reservation': 'include-reservation.test.ts',
  'key-hyphen-position': 'key-hyphen-position.test.ts',
  'numeric-obj-array': 's15-numeric-obj-array.test.ts',
  'optional-cycle-repeat': 'issue199-optional-cycle-reentry.test.ts',
  'path-empty-segment': 'issue68-path-empty-segment.test.ts',
  'path-expr-whitespace': 'path-expr-whitespace.test.ts',
  'properties-conflict': 'conformance/properties-conflict.test.ts',
  'properties-syntax': 'conformance/properties-syntax.test.ts',
  'quoted-control': 'issue130-quoted-control.test.ts',
  'resolution-model': 'resolution-window-fixtures.test.ts',
  'resolve-memo': 'resolution-window-fixtures.test.ts',
  'self-ref-lookback': 's13a13-self-ref-lookback.test.ts',
  'stack-override': 'resolution-window-fixtures.test.ts',
  'subst-removed-target': 'resolution-window-fixtures.test.ts',
  'subst-tokenize': 'lightbend/subst-tokenize.test.ts',
  'units-default': 's18-units-default.test.ts',
  'unquoted-forbidden': 'issue68-path-empty-segment.test.ts',
  'unquoted-parens': 'unquoted-parens.test.ts',
  'unquoted-starts': 's8-unquoted-starts.test.ts',
  ...Object.fromEntries(GENERIC_GROUPS.map(g => [g, 'xx-groups.test.ts'])),
}

// equivNN/ run in lightbend/lightbend.test.ts, found by their name.
const EQUIV = /^equiv\d+$/

// Fetched directories no test reads as fixtures of their own.
const NOT_RUN: Record<string, string> = {
  beanconfig: "Lightbend's bean-binding input (ConfigBeanFactory); ts.hocon has no bean binding",
  subdir: 'include targets of the Lightbend root mirror (lightbend/lightbend.test.ts)',
}

describe('testdata/hocon inventory', () => {
  const dirs = existsSync(HOCON_DIR)
    ? readdirSync(HOCON_DIR).filter(d => statSync(join(HOCON_DIR, d)).isDirectory()).sort()
    : []

  it('every fetched group is run by a test file or listed as not run', () => {
    expect(dirs.length, 'testdata/hocon is missing or empty; run `make testdata`').toBeGreaterThan(0)
    const unclaimed = dirs.filter(d => !(d in RUN_BY) && !(d in NOT_RUN) && !EQUIV.test(d))
    expect(unclaimed, 'groups nothing runs: add a runner, or a NOT_RUN entry with the reason').toEqual([])
  })

  it('every listed group is fetched, and its test file exists', () => {
    const listed = [...Object.keys(RUN_BY), ...Object.keys(NOT_RUN)]
    expect(listed.filter(g => !dirs.includes(g)), 'listed groups xx.hocon does not have').toEqual([])
    const files = [...new Set(Object.values(RUN_BY))]
    expect(files.filter(f => !existsSync(new URL(`./${f}`, import.meta.url))), 'missing test files').toEqual([])
  })
})
