// tests/s18-units-default.test.ts
//
// S18.1 + S18.4 — Default unit for bare number and no-unit string.
// Fixture-driven conformance against xx.hocon/testdata/hocon/units-default/.
//
// Duration fixtures (ud01-ud08): getDuration default unit = ms.
// Bytes fixtures (ub01-ub06): getBytes default unit = bytes (Math.trunc for fractional).
// E20 fixtures (ud09-ud11, ub07-ub08): unit arithmetic is exact decimal.
// E21 fixtures (ud12-ud13): a duration that cannot be represented is an error.
// Negative edge cases (un01-un03): empty/ws-only/unit-only strings → error.
//
// Period fixtures (up01-up05): getPeriod default unit = days, integer only.
//
// Every fixture in testdata/hocon/units-default/ runs (tests/_helpers/fixture-group.ts).
// The group has no sidecars: each fixture's assertion is below, keyed by its
// ID, and a fixture with none fails.
import { describe, expect } from 'vitest'
import { ConfigError } from '../src/errors.js'
import { parse } from '../src/index.js'
import { listFixtures, runFixtureGroup } from './_helpers/fixture-group.js'
import type { Fixture } from './_helpers/fixture-group.js'

type Config = ReturnType<typeof parse>
const load = (f: Fixture): Config => parse(f.text())

const duration = (ms: number, ns?: number) => (f: Fixture): void => {
  expect(load(f).getDuration('t')).toBe(ms)
  if (ns !== undefined) expect(load(f).getDuration('t', 'ns')).toBe(ns)
}
const durationRejected = (f: Fixture): void => {
  expect(() => load(f).getDuration('t')).toThrow(ConfigError)
}
const bytes = (want: number, key = 'b') => (f: Fixture): void => {
  expect(load(f).getBytes(key)).toBe(want)
}
const bytesRejected = (f: Fixture): void => {
  expect(() => load(f).getBytes('b')).toThrow(ConfigError)
}
const period = (days: number) => (f: Fixture): void => {
  expect(load(f).getPeriod('p')).toEqual({ years: 0, months: 0, days })
}

const ASSERTIONS: Record<string, (f: Fixture) => void> = {
  // S18.4 + S18.1 — duration no-unit fallthrough: default unit ms.
  'ud01-duration-bare': duration(500), // "500"
  'ud02-duration-leading-ws': duration(500), // " 500"
  'ud03-duration-trailing-ws': duration(500), // "500 "
  'ud04-duration-both-ws': duration(500), // " 500 "
  // Per-family Lightbend-faithful: duration accepts fractional (double-parse).
  'ud05-duration-fractional': duration(500.5), // "500.5"
  'ud06-duration-negative': duration(-500), // "-500": negative allowed at the accessor
  'ud07-duration-with-unit': duration(500), // "500ms" (unit-present path)
  'ud08-duration-ws-between': duration(500), // "500 ms" (WS between)
  // E20 — exact decimal unit arithmetic.
  'ud09-duration-fractional-exact': duration(1001, 1001000000), // "1.001s", not 1000.9999999999999
  'ud10-duration-fractional-exact-hours': duration(8280000, 8280000000000), // "2.3h", not 8279999.999999999
  'ud11-duration-fractional-exact-no-unit': duration(1.001, 1001000), // "1.001" no unit
  // E21 — an unrepresentable duration is an error, not Infinity.
  'ud12-duration-overflow-rejected': durationRejected, // 10^400 days
  'ud13-duration-overflow-fractional-rejected': durationRejected, // 10^400.5 days
  // E20 — exponent forms (xx.hocon#111).
  'ud14-duration-exponent-unit': duration(100000),
  'ud15-duration-exponent-fraction': duration(150000),
  'ud16-duration-exponent-no-unit': duration(1000),
  'ud17-duration-exponent-number-value': duration(1000),
  'ud18-duration-negative-exponent': duration(1, 1000000), // exact in ns
  'ud19-duration-exponent-overflow': durationRejected, // 1e400s overflows (E21)
  'ud20-duration-exponent-bad-mantissa': durationRejected, // 1e3.5ms is invalid

  // S18.4 + S18.1 — bytes no-unit fallthrough: default unit bytes.
  'ub01-bytes-bare': bytes(1024), // "1024"
  'ub02-bytes-leading-trailing-ws': bytes(1024), // " 1024 "
  'ub03-bytes-fractional-truncated': bytes(1024), // "1024.5": Math.trunc per Lightbend BigDecimal.toBigInteger
  'ub04-bytes-negative-accessor-rejects': bytesRejected, // "-1": positive-only accessor invariant
  'ub05-bytes-with-unit': bytes(1_024 * 1_024), // "1024K": single-letter K (S21.4)
  'ub06-bytes-empty-rejected': bytesRejected, // ""
  'ub07-bytes-fractional-unit-truncated': bytes(1000), // "1.0009kB": truncated, not rounded
  'ub08-bytes-fractional-unit-exact': bytes(1001), // "1.001kB": exact before truncation
  'ub09-bytes-exponent-unit': bytes(1000000),
  'ub10-bytes-exponent-no-unit': bytes(1000),
  'ub11-bytes-exponent-binary': bytes(204800),
  'ub12-bytes-negative-exponent-truncated': f => {
    bytes(1)(f)
    bytes(1000, 'b2')(f)
  },
  'ub13-bytes-exponent-overflow': bytesRejected, // 1e400B overflows

  // S18.4 — negative edge cases: empty / ws-only / unit-only strings.
  'un01-empty-duration': durationRejected, // ""
  'un02-ws-only-duration': durationRejected, // "   "
  'un03-unit-only-duration': durationRejected, // "ms": a number is required

  // S18.4 — period no-unit: default unit days, integer only.
  'up01-period-bare': period(7), // "7"
  'up02-period-leading-trailing-ws': period(7), // " 7 "
  'up03-period-fractional-rejected': f => {
    expect(() => load(f).getPeriod('p')).toThrow(ConfigError) // "7.5": integer only
  },
  'up04-period-negative': period(-7), // "-7": negative allowed
  'up05-period-with-unit': period(49), // "7w": weeks fold into days
}

describe('S18.1 + S18.4 — units-default fixtures', () => {
  runFixtureGroup({
    group: 'units-default',
    sidecars: false,
    minFixtures: 41,
    fixtures: listFixtures('units-default'),
    check: () => [],
    overrides: ASSERTIONS,
  })
})
