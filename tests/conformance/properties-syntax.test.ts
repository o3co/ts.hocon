// tests/conformance/properties-syntax.test.ts
//
// S23.5 / S23.6 conformance — xx.hocon fixture loop for the full
// java.util.Properties syntax. Both items were globally out-of-scope until
// 2026-07-24; the expectations are generated from Lightbend, which reads an
// included .properties file with java.util.Properties.
//
// Fixtures:
//   ps01-continuation       backslash continuations, and the ones that aren't
//   ps02-escapes            \t \n \r \f, unicode, unknown escape, literal backslash
//   ps03-separators         = : and whitespace; escaped separators stay in the key
//   ps04-value-whitespace   a value keeps its trailing whitespace
//   ps05-astral             a surrogate pair and a directly written astral char
//
// parseProperties() returns Record<string, unknown>, so the parsed result is
// compared straight against the sidecar.

import { describe, it, expect } from 'vitest'
import { listFixtures, runFixtureGroup, sidecarFailures } from '../_helpers/fixture-group.js'
import { parseProperties } from '../../src/internal/properties/properties.js'

describe('S23.5/S23.6 conformance — properties-syntax fixtures', () => {
  // Every fixture in testdata/hocon/properties-syntax/ (tests/_helpers/fixture-group.ts)
  // parses to its -expected.json.
  runFixtureGroup({
    group: 'properties-syntax',
    fixtures: listFixtures('properties-syntax', { ext: ['.properties'] }),
    check: f => sidecarFailures(f, () => parseProperties(f.text()), () => true),
    title: f => `${f.file} — matches the Lightbend oracle`,
  })
})
