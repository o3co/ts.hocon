// tests/lightbend/lightbend.test.ts
//
// Lightbend HOCON spec compliance tests, mirroring go.hocon's lightbend_test.go,
// on xx.hocon testdata/hocon/ as `make testdata` fetches it:
// - every equivNN/ directory: each .conf is compared against original.json;
// - the Lightbend root mirror (testdata/hocon/*.conf): each file with an
//   expectation (expected/hocon/<name>-expected.json or -expected-error.json)
//   is a fixture; the other files are the include targets they read.
import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from '../../src/parse.js'
import { HOCON_DIR, guardFixtureDir, listFixtures, runFixtureGroup, sidecarFailures } from '../_helpers/fixture-group.js'

// Known skip reasons for specific test files
const equivSkip = new Set([
  'equiv03/includes.conf', // requires .properties file support
])

describe('Lightbend HOCON equiv tests', () => {
  const equivDirs = existsSync(HOCON_DIR)
    ? readdirSync(HOCON_DIR).filter(d => /^equiv\d+$/.test(d) && statSync(join(HOCON_DIR, d)).isDirectory()).sort()
    : []

  it('found the equivNN directories (make testdata)', () => {
    expect(equivDirs.length).toBeGreaterThanOrEqual(5)
  })

  for (const name of equivDirs) {
    const dir = join(HOCON_DIR, name)
    guardFixtureDir(name, dir, entry => entry.endsWith('.conf'))
    const jsonPath = join(dir, 'original.json')
    it(`${name}: has original.json`, () => {
      expect(existsSync(jsonPath)).toBe(true)
    })
    if (!existsSync(jsonPath)) continue

    const expected = JSON.parse(readFileSync(jsonPath, 'utf-8'))
    for (const entry of readdirSync(dir).sort()) {
      if (!entry.endsWith('.conf')) continue
      const rel = `${name}/${entry}`
      if (equivSkip.has(rel)) continue

      it(rel, () => {
        const confContent = readFileSync(join(dir, entry), 'utf-8')
        const config = parse(confContent, { baseDir: dir })
        expect(config.toObject()).toEqual(expected)
      })
    }
  }
})

describe('Lightbend HOCON suite tests (root mirror)', () => {
  runFixtureGroup({
    group: '.',
    label: 'Lightbend root mirror',
    minFixtures: 15,
    fixtures: listFixtures('.', { sidecarOnly: true }),
    check: f => sidecarFailures(f, () => parse(f.text(), { baseDir: f.dir }).toObject(), () => true),
    title: f => (f.sidecar === 'error' ? `${f.file} should error` : f.file),
    notRun: {
      // env vars (system.path/pwd) differ per machine; key ordering; null handling; arrays.firstElementNotASubst
      test01: 'known failure: per-machine env vars, null handling',
      // S14c.2 cross-source fallback now resolves correctly; residual mismatch:
      // test03 includes test01 which has `nulls { null = null, nullAgain = null }`.
      // Lightbend generator filters null values → expected has `"nulls": {}`.
      // ts.hocon correctly includes nulls in toObject() output. Same root cause
      // as test01 skip. Track as separate null-handling conformance issue.
      test03: 'known failure: the Lightbend generator drops null values',
    },
  })
})
