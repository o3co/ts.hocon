// tests/unquoted-parens.test.ts
//
// Paren-in-unquoted-string conformance (xx.hocon#34/#35) — up01-up06 fixtures.
// Every fixture in testdata/hocon/unquoted-parens/ (tests/_helpers/fixture-group.ts):
// `.error` → parse throws; `-expected.json` → toObject() matches the JSON.
//
// HOCON.md L274 lists the forbidden set for unquoted strings.  Parentheses
// `(` and `)` are NOT in that set, so they must be accepted verbatim in
// unquoted value position.  All 6 fixtures are success fixtures — they have
// only `-expected.json` sidecars, no `.error` sidecars.
//
// ts.hocon is already spec-compliant for this rule (verified against 8 edge
// cases prior to this wire-up).  This file exists solely to lock in
// regression coverage against the Lightbend typesafe-config 1.4.3 ground
// truth shipped in xx.hocon#35 (commit 5b9c1ba).
//
// Background: external report xx.hocon#34 from @cgordon; go.hocon is the
// only outlier and gets a separate impl PR (o3co/go.hocon#100).

import { describe } from 'vitest'
import { parse } from '../src/index.js'
import { listFixtures, runFixtureGroup, sidecarFailures } from './_helpers/fixture-group.js'

describe('unquoted-parens — fixture conformance (xx.hocon#34)', () => {
  runFixtureGroup({
    group: 'unquoted-parens',
    minFixtures: 6,
    fixtures: listFixtures('unquoted-parens'),
    check: f => sidecarFailures(f, () => parse(f.text()).toObject(), () => true),
  })
})
