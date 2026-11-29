// tests/conformance/byte-single-letter.test.ts
//
// S21.4 conformance — xx.hocon fixture loop for single-letter byte abbreviations.
// Fixtures store raw strings like { "b": "1K" }; this test calls getBytes("b")
// and asserts the byte-count values per HOCON.md L1385 (powers of two).
//
// Expected byte counts (Lightbend typesafe-config 1.4.3 verified):
//   bsl01-1K.conf      → getBytes("b") = 1024       (2^10)
//   bsl02-1k.conf      → getBytes("b") = 1024       (2^10, lowercase)
//   bsl03-1M.conf      → getBytes("b") = 1048576    (2^20)
//   bsl04-1G.conf      → getBytes("b") = 1073741824 (2^30)
//   bsl05-1T.conf      → getBytes("b") = 1099511627776 (2^40)
//   bsl06-1P.conf      → getBytes("b") = 1125899906842624 (2^50)
//   bsl07-1E.conf      → getBytes("b") throws ConfigError (2^60 > MAX_SAFE_INTEGER)
//   bsl08-1024K.conf   → getBytes("b") = 1048576    (1024 × 1024)
//   bsl09-05K.conf     → getBytes("b") = 512        (0.5 × 1024)
//
// Every fixture in testdata/hocon/byte-single-letter/ (tests/_helpers/fixture-group.ts):
// the parse tree matches its -expected.json, and getBytes("b") is pinned per
// fixture ID below.

import { describe, expect } from 'vitest'
import { ConfigError, parse } from '../../src/index.js'
import { listFixtures, runFixtureGroup, sidecarFailures } from '../_helpers/fixture-group.js'
import type { Fixture } from '../_helpers/fixture-group.js'

const bytes = (want: number) => (f: Fixture): void => {
  expect(parse(f.text()).getBytes('b')).toBe(want)
}

describe('S21.4 conformance — byte-single-letter fixtures', () => {
  runFixtureGroup({
    group: 'byte-single-letter',
    minFixtures: 9,
    fixtures: listFixtures('byte-single-letter'),
    check: f => sidecarFailures(f, () => parse(f.text()).toObject(), () => true),
    overrides: {
      'bsl01-1K': bytes(1024), // 2^10, K = kibibyte
      'bsl02-1k': bytes(1024), // lowercase k
      'bsl03-1M': bytes(1_048_576), // 2^20
      'bsl04-1G': bytes(1_073_741_824), // 2^30
      'bsl05-1T': bytes(1_099_511_627_776), // 2^40
      'bsl06-1P': bytes(1_125_899_906_842_624), // 2^50
      // 2^60 > MAX_SAFE_INTEGER
      'bsl07-1E': f => {
        expect(() => parse(f.text()).getBytes('b')).toThrow(ConfigError)
      },
      'bsl08-1024K': bytes(1_048_576), // 1024 × 1024
      'bsl09-05K': bytes(512), // 0.5 × 1024
    },
  })
})
