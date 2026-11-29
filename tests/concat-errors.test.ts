// tests/concat-errors.test.ts
//
// S10 concat type-check conformance (Phase 6 #3b): every fixture in
// testdata/hocon/concat-errors/ (tests/_helpers/fixture-group.ts).
//   <name>.error → parse/resolve throws ResolveError
//   <name>-expected.json → toObject() matches the JSON

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from '../src/index.js'
import { ResolveError } from '../src/errors.js'
import { HOCON_DIR, listFixtures, runFixtureGroup, sidecarFailures } from './_helpers/fixture-group.js'

const confDir = join(HOCON_DIR, 'concat-errors')

describe('S10 concat type-check — concat-errors fixture conformance', () => {
  runFixtureGroup({
    group: 'concat-errors',
    minFixtures: 15,
    fixtures: listFixtures('concat-errors'),
    check: f => sidecarFailures(f, () => parse(f.text()).toObject(), e => e instanceof ResolveError),
  })
})

// ---- Fix #3b: concat type-mismatch errors must carry non-zero line/col ----
describe('S10 concat type-mismatch errors carry source position', () => {
  it('ce01 array+object error has non-zero line/col', () => {
    // ce01-array-plus-object.conf: `a = [1] { b: 2 }` — concat on line 1, col 5
    const conf = readFileSync(join(confDir, 'ce01-array-plus-object.conf'), 'utf-8')
    let caught: unknown
    try { parse(conf) } catch (e) { caught = e }
    expect(caught).toBeInstanceOf(ResolveError)
    const err = caught as ResolveError
    expect(err.line).toBeGreaterThan(0)
    expect(err.col).toBeGreaterThan(0)
  })

  it('ce06 scalar+object error has non-zero line/col', () => {
    // ce06-scalar-plus-object.conf: `a = x { b: 1 }` — concat on line 1, col 5
    const conf = readFileSync(join(confDir, 'ce06-scalar-plus-object.conf'), 'utf-8')
    let caught: unknown
    try { parse(conf) } catch (e) { caught = e }
    expect(caught).toBeInstanceOf(ResolveError)
    const err = caught as ResolveError
    expect(err.line).toBeGreaterThan(0)
    expect(err.col).toBeGreaterThan(0)
  })
})
