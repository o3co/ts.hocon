// tests/key-hyphen-position.test.ts
//
// Key-position S8.6 conformance (xx.hocon#42, E13) — kh01-kh08 fixtures.
// Every fixture in testdata/hocon/key-hyphen-position/ (tests/_helpers/fixture-group.ts):
// `.error` → parse throws; `-expected.json` → toObject() matches the JSON.
//
// HOCON.md L270-276 (S8.6) forbids unquoted strings from BEGINNING with `-`
// (unless followed by a digit). That rule is value-position only: Lightbend's
// path parser accepts hyphen-start segments verbatim in field-key position.
// ts.hocon previously over-enforced S8.6 on every dot-split key segment,
// rejecting all 8 cases. See docs/extra-spec-conventions.md E13 (xx.hocon).
//
// All 8 fixtures are success fixtures (no .error sidecars).

import { describe } from 'vitest'
import { parse } from '../src/index.js'
import { listFixtures, runFixtureGroup, sidecarFailures } from './_helpers/fixture-group.js'

describe('key-hyphen-position — fixture conformance (xx.hocon#42, E13)', () => {
  runFixtureGroup({
    group: 'key-hyphen-position',
    minFixtures: 8,
    fixtures: listFixtures('key-hyphen-position'),
    check: f => sidecarFailures(f, () => parse(f.text()).toObject(), () => true),
  })
})
