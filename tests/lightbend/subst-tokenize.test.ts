// tests/lightbend/subst-tokenize.test.ts
//
// Conformance tests for substitution body tokenization.
// Every fixture in xx.hocon testdata/hocon/subst-tokenize/ (tests/_helpers/fixture-group.ts):
// `-expected.json` → toObject() matches it; `-expected-error.json` → parse throws.
import { describe } from 'vitest'
import { parse } from '../../src/parse.js'
import { listFixtures, runFixtureGroup, sidecarFailures } from '../_helpers/fixture-group.js'

describe('subst-tokenize conformance', () => {
  runFixtureGroup({
    group: 'subst-tokenize',
    minFixtures: 31,
    fixtures: listFixtures('subst-tokenize'),
    check: f => sidecarFailures(f, () => parse(f.text()).toObject(), () => true),
  })
})
