// tests/include-reservation.test.ts
//
// S12.5 include-key reservation conformance (Phase 6 #3e): every fixture in
// testdata/hocon/include-reservation/ (tests/_helpers/fixture-group.ts).
//   <name>.error → parse throws ParseError
//   <name>-expected.json → toObject() matches the JSON
// `*-inner.conf` files are include targets, not fixtures.
//
// Per-impl override: ts.hocon enforces S12.5 strictly for ir03/ir04 even though
// xx.hocon has no sidecar for them (Lightbend silently accepts include.foo=1 and
// a={include.bar=1}; ts.hocon follows strict HOCON.md L570).

import { describe, expect } from 'vitest'
import { parse } from '../src/index.js'
import { ParseError } from '../src/errors.js'
import { listFixtures, runFixtureGroup, sidecarFailures } from './_helpers/fixture-group.js'
import type { Fixture } from './_helpers/fixture-group.js'

// ts.hocon rejects these E9 fixtures, which Lightbend accepts (strict HOCON.md L570).
const strictReject = (f: Fixture): void => {
  expect(() => parse(f.text())).toThrow(ParseError)
}

describe('S12.5 include-reservation — fixture conformance', () => {
  runFixtureGroup({
    group: 'include-reservation',
    minFixtures: 14,
    fixtures: listFixtures('include-reservation', { skipFile: file => file.endsWith('-inner.conf') }),
    check: f => sidecarFailures(f, () => parse(f.text(), { baseDir: f.dir }).toObject(), e => e instanceof ParseError),
    overrides: {
      'ir03-include-dot-foo-equals': strictReject,
      'ir04-include-nested-object': strictReject,
    },
  })
})
