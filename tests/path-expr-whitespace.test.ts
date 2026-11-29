// tests/path-expr-whitespace.test.ts
//
// Path-expression whitespace preservation (xx.hocon#42, E13) — pw01-pw07.
// Every fixture in testdata/hocon/path-expr-whitespace/ (tests/_helpers/fixture-group.ts):
// `.error` → parse throws; `-expected.json` → toObject() matches the JSON.
//
// Lightbend preserves literal whitespace adjacent to dots in path expressions:
//   a b. c = 1   →  {"a b":{" c":1}}     // leading space on " c" preserved
//   a b.\tc = 1  →  {"a b":{"\tc":1}}    // tab preserved (HOCON_WS includes tab)
// ts.hocon previously stripped leading whitespace from post-dot segments.
// See docs/extra-spec-conventions.md E13 (xx.hocon).
//
// 6 success fixtures + 1 error fixture (pw06: trailing-dot still BadPath —
// loosening does NOT cascade into empty path segments).

import { describe } from 'vitest'
import { parse } from '../src/index.js'
import { listFixtures, runFixtureGroup, sidecarFailures } from './_helpers/fixture-group.js'

describe('path-expr-whitespace — fixture conformance (xx.hocon#42, E13)', () => {
  runFixtureGroup({
    group: 'path-expr-whitespace',
    minFixtures: 7,
    fixtures: listFixtures('path-expr-whitespace'),
    check: f => sidecarFailures(f, () => parse(f.text()).toObject(), () => true),
  })
})
