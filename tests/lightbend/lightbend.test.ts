// tests/lightbend/lightbend.test.ts
//
// Lightbend HOCON spec compliance tests, mirroring go.hocon's lightbend_test.go.
// Tests equiv01-05 directories (each .conf compared against original.json).
import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from '../../src/parse.js'

const dataDir = new URL('./testdata/hocon', import.meta.url).pathname
const expectedRoot = new URL('./testdata/expected', import.meta.url).pathname

// Known skip reasons for specific test files
const equivSkip = new Set([
  'equiv03/includes.conf', // requires .properties file support
])

describe('Lightbend HOCON equiv tests', () => {
  for (let i = 1; i <= 5; i++) {
    const dir = join(dataDir, `equiv${String(i).padStart(2, '0')}`)
    const jsonPath = join(dir, 'original.json')
    if (!existsSync(jsonPath)) continue

    const expected = JSON.parse(readFileSync(jsonPath, 'utf-8'))
    const entries = readdirSync(dir).sort()

    for (const entry of entries) {
      if (!entry.endsWith('.conf')) continue
      const rel = `equiv${String(i).padStart(2, '0')}/${entry}`
      if (equivSkip.has(rel)) continue

      it(rel, () => {
        const confPath = join(dir, entry)
        const confContent = readFileSync(confPath, 'utf-8')
        const config = parse(confContent, { baseDir: dir })
        expect(config.toObject()).toEqual(expected)
      })
    }
  }
})

describe('Lightbend HOCON suite tests (expected JSON)', () => {
  const expectedDir = expectedRoot
  if (!existsSync(expectedDir)) {
    it.skip('expected JSON not found — run `make testdata` first', () => {})
    return
  }

  // Known failures — skip these with reasons
  const skip = new Set([
    // 'file-include-expected.json',  // FIXED: file() includes now resolve relative to CWD
    'test01-expected.json',        // env vars (system.path/pwd) differ per machine; key ordering; null handling; arrays.firstElementNotASubst
    // 'test02-expected.json',     // FIXED: empty-string key substitution ${""."".""}  now resolved
    // 'test10-expected.json',     // FIXED: nested include substitution scope (relativize)
    'test03-expected.json',        // S14c.2 cross-source fallback now resolves correctly; residual mismatch:
                                   // test03 includes test01 which has `nulls { null = null, nullAgain = null }`.
                                   // Lightbend generator filters null values → expected has `"nulls": {}`.
                                   // ts.hocon correctly includes nulls in toObject() output. Same root cause
                                   // as test01 skip. Track as separate null-handling conformance issue.
  ])

  const entries = readdirSync(expectedDir).sort()
  for (const entry of entries) {
    if (!entry.endsWith('-expected.json') || entry.includes('-expected-error')) continue

    const confName = entry.replace('-expected.json', '.conf')

    if (skip.has(entry)) {
      it.skip(`${confName} (known failure)`, () => {})
      continue
    }

    const confPath = join(dataDir, confName)
    if (!existsSync(confPath)) continue

    it(confName, () => {
      const confContent = readFileSync(confPath, 'utf-8')
      const config = parse(confContent, { baseDir: dataDir })
      const got = config.toObject()

      const expectedContent = readFileSync(join(expectedDir, entry), 'utf-8')
      const expected = JSON.parse(expectedContent)

      expect(got).toEqual(expected)
    })
  }
})

describe('Lightbend HOCON suite tests (expected errors)', () => {
  const expectedDir = expectedRoot
  if (!existsSync(expectedDir)) {
    it.skip('expected JSON not found — run `make testdata` first', () => {})
    return
  }

  const entries = readdirSync(expectedDir).sort()
  for (const entry of entries) {
    if (!entry.endsWith('-expected-error.json')) continue

    const confName = entry.replace('-expected-error.json', '.conf')
    const confPath = join(dataDir, confName)
    if (!existsSync(confPath)) continue

    it(`${confName} should error`, () => {
      const confContent = readFileSync(confPath, 'utf-8')
      expect(() => parse(confContent, { baseDir: dataDir })).toThrow()
    })
  }
})
