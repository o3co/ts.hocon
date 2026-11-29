// tests/conformance/properties-conflict.test.ts
//
// S23.4 conformance — xx.hocon fixture loop for .properties object-wins rule.
// Reads .properties via parseProperties() directly and asserts the resolved
// nested object matches the -expected.json sidecar (HOCON.md L1485).
//
// Fixtures:
//   pc01-forward.properties    → { a: { b: "world" } }  (a=hello;a.b=world)
//   pc02-reverse.properties    → { a: { b: "world" } }  (a.b=world;a=hello — same after sort)
//   pc03-deep-forward.properties → { a: { b: { c: "v1" } } }
//   pc04-deep-reverse.properties → { a: { b: { c: "v2" } } }
//
// Note: parseProperties() returns Record<string, unknown>, not a Config object.
// We compare directly against the parsed expected JSON sidecar.

import { describe, it, expect } from 'vitest'
import { listFixtures, runFixtureGroup, sidecarFailures } from '../_helpers/fixture-group.js'
import { parseProperties } from '../../src/internal/properties/properties.js'

describe('S23.4 conformance — properties-conflict fixtures', () => {
  // Every fixture in testdata/hocon/properties-conflict/ (tests/_helpers/fixture-group.ts)
  // parses to its -expected.json.
  runFixtureGroup({
    group: 'properties-conflict',
    fixtures: listFixtures('properties-conflict', { ext: ['.properties'] }),
    check: f => sidecarFailures(f, () => parseProperties(f.text()), () => true),
    title: f => `${f.file} — object wins, matches expected JSON`,
  })
})
