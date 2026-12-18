// Copyright 2026 1o1 Co. Ltd.
// SPDX-License-Identifier: Apache-2.0
//
// tests/fixture-group.test.ts
// The directory-enumerating group runner (tests/_helpers/fixture-group.ts) on a
// synthetic fixture directory, with a registrar that records the tests it
// registers, so the ones that must fail can be run and checked here.

import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guardFixtureDir, listFixtures, runFixtureGroup, sidecarFailures } from './_helpers/fixture-group.js'
import type { Fixture, Registrar } from './_helpers/fixture-group.js'
import type { KnownGap } from './_helpers/known-gaps.js'

const root = mkdtempSync(join(tmpdir(), 'ts-hocon-fixture-group-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const roots = { hocon: join(root, 'hocon'), expected: join(root, 'expected') }

/** A group dir under the synthetic roots: `files` maps a path to its text. */
function group(name: string, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path.startsWith('expected/') ? '' : 'hocon', path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, text)
  }
  mkdirSync(join(roots.hocon, name), { recursive: true })
  return join(roots.hocon, name)
}

/** A registrar that records each test, to run it on demand. */
function recorder() {
  const tests = new Map<string, () => void>()
  const skipped: string[] = []
  const reg: Registrar = { test: (title, fn) => tests.set(title, fn), skip: title => skipped.push(title) }
  const outcome = (title: string): string => {
    const fn = tests.get(title)
    if (fn === undefined) throw new Error(`no test ${title}; have ${[...tests.keys()].join(' | ')}`)
    try {
      fn()
      return 'pass'
    } catch (e) {
      return `fail: ${(e as Error).message}`
    }
  }
  return { reg, tests, skipped, outcome }
}

// Reads `a = <n>` as the fixture's value; `boom` throws.
const read = (f: Fixture) => () => {
  const text = f.text().trim()
  if (text === 'boom') throw new Error('boom')
  if (text === 'raw') throw 'raw' // eslint-disable-line no-throw-literal
  return JSON.parse(text) as unknown
}

describe('listFixtures', () => {
  const dir = group('g1', {
    'g1/a1.conf': '{"a":1}',
    'g1/a2.conf': 'boom',
    'g1/a3.conf': '{"a":3}',
    'g1/a4.properties': '{}',
    'g1/a5-inner.conf': '{}',
    'expected/g1/a1-expected.json': '{"a":1}',
    'expected/g1/a2.error': 'Exception class: X\nCategory: CycleError\nMessage: m\n',
    'expected/g1/a3-expected-error.json': '{"category":"TypeError"}',
  })
  mkdirSync(join(dir, 'sub.conf'), { recursive: true }) // a directory named like a fixture

  it('finds each fixture with its sidecar kind', () => {
    const fs = listFixtures('g1', { roots, skipFile: f => f.endsWith('-inner.conf') })
    expect(fs.map(f => [f.id, f.sidecar])).toEqual([
      ['a1', 'json'],
      ['a2', 'error'],
      ['a3', 'error'],
    ])
    expect(fs[0]!.expectedJson()).toEqual({ a: 1 })
    expect(fs[1]!.expectedCategory()).toBe('CycleError')
    expect(fs[2]!.expectedCategory()).toBe('TypeError')
  })

  it('takes other extensions, and drops the files without a sidecar when asked', () => {
    expect(listFixtures('g1', { roots, ext: ['.properties'] }).map(f => f.id)).toEqual(['a4'])
    expect(listFixtures('g1', { roots, sidecarOnly: true }).map(f => f.id)).toEqual(['a1', 'a2', 'a3'])
  })

  it('a missing group has no fixtures', () => {
    expect(listFixtures('nope', { roots })).toEqual([])
  })
})

describe('sidecarFailures', () => {
  const fx = (sidecar: Fixture['sidecar'], text: string, want: unknown = { a: 1 }, category = 'ParseError'): Fixture => ({
    id: 'x',
    file: 'x.conf',
    path: '/x.conf',
    dir: '/',
    sidecar,
    text: () => text,
    expectedJson: () => want,
    expectedCategory: () => {
      if (category === 'none') throw new Error('x: the sidecar names no error category')
      return category
    },
  })
  // Every error is a ParseError unless the test says otherwise.
  const kinds = (f: Fixture, category: (e: unknown) => string | undefined = () => 'ParseError') =>
    sidecarFailures(f, read(f), category).map(x => `${x.check}: ${x.kind}: ${x.detail}`)

  it('a json sidecar wants the value, compared by entries', () => {
    expect(kinds(fx('json', '{"a":1}'))).toEqual([])
    expect(kinds(fx('json', '[{"a":[1]}]'))).toEqual(['parse: wrong-value: want {"a":1}, got [{"a":[1]}]'])
    expect(kinds(fx('json', 'boom'))).toEqual(['parse: threw: Error: boom'])
    const nullProto = Object.assign(Object.create(null) as object, { a: 1 })
    expect(sidecarFailures(fx('json', ''), () => nullProto)).toEqual([])
  })

  it('an error sidecar wants an error of its category, and names both on a mismatch', () => {
    expect(kinds(fx('error', 'boom'))).toEqual([])
    expect(kinds(fx('error', 'boom', undefined, 'CycleError'))).toEqual([
      'parse (want CycleError, got ParseError): wrong-error: Error: boom',
    ])
    expect(kinds(fx('error', 'raw'), () => undefined)).toEqual([
      'parse (want ParseError, got no category): wrong-error: raw',
    ])
    expect(kinds(fx('error', '{"a":1}'))).toEqual(['parse: no-error: parsed to {"a":1}'])
  })

  it('an error sidecar without a category is a fault of the fixture: it throws before the read', () => {
    let ran = false
    expect(() => sidecarFailures(fx('error', 'boom', undefined, 'none'), () => (ran = true))).toThrow(/names no error category/)
    expect(ran).toBe(false)
  })

  it('no sidecar, nothing to check', () => {
    expect(kinds(fx('none', 'boom'))).toEqual([])
  })
})

describe('guardFixtureDir', () => {
  const empty = group('empty', {})

  it('fails on a missing or empty directory, passes on one with an entry', () => {
    const r = recorder()
    guardFixtureDir('missing', join(root, 'nope'), undefined, r.reg)
    guardFixtureDir('empty', empty, undefined, r.reg)
    guardFixtureDir('g1', join(roots.hocon, 'g1'), e => e.endsWith('.conf'), r.reg)
    const title = (l: string) => `${l}: fixture directory fetched and not empty (make testdata)`
    expect(r.outcome(title('missing'))).toMatch(/is missing; run `make testdata`/)
    expect(r.outcome(title('empty'))).toMatch(/holds no fixture/)
    expect(r.outcome(title('g1'))).toBe('pass')
  })
})

describe('runFixtureGroup', () => {
  group('g2', {
    'g2/b1.conf': '{"a":1}',
    'g2/b2.conf': '{"a":2}',
    'g2/b3.conf': 'boom',
    'g2/b4.conf': '{"a":4}',
    'g2/b5.conf': '{"a":5}',
    'g2/b6.conf': '{"a":6}',
    'expected/g2/b1-expected.json': '{"a":1}',
    'expected/g2/b2-expected.json': '{"a":0}',
    'expected/g2/b3.error': 'Exception class: X\nCategory: ParseError\nMessage: m\n',
    'expected/g2/b6-expected.json': '{"a":6}',
  })
  const fixtures = listFixtures('g2', { roots })
  const gap = (fixtureFrom?: string): KnownGap => ({
    reason: 'r',
    failures: [{ check: 'parse', kind: 'wrong-value' }],
    ...(fixtureFrom === undefined ? {} : { fixtureFrom }),
  })

  const run = (extra: Partial<Parameters<typeof runFixtureGroup>[0]> = {}) => {
    const r = recorder()
    runFixtureGroup(
      {
        group: 'g2',
        dir: join(roots.hocon, 'g2'),
        expectedDir: join(roots.expected, 'g2'),
        fixtures,
        check: f => sidecarFailures(f, read(f), e => ((e as Error).message === 'boom' ? 'ParseError' : undefined)),
        overrides: { b4: f => expect(read(f)()).toEqual({ a: 4 }) },
        notRun: { b5: 'not for ts' },
        gaps: new Map([['b2', gap()]]),
        ...extra,
      },
      r.reg,
    )
    return r
  }

  it('runs each fixture by its sidecar, a gap, an override, and a not-run entry', () => {
    const r = run()
    expect(r.outcome('g2: fixture directory fetched and not empty (make testdata)')).toBe('pass')
    expect(r.outcome('expected/g2: fixture directory fetched and not empty (make testdata)')).toBe('pass')
    expect(r.outcome('g2: found at least 1 fixture')).toBe('pass')
    expect(r.outcome('g2: every override and not-run entry names a fixture')).toBe('pass')
    expect(r.outcome('b1.conf: matches -expected.json')).toBe('pass')
    expect(r.outcome('b2.conf: matches -expected.json (known gap: see KNOWN_GAPS)')).toBe('pass')
    expect(r.outcome('b3.conf: rejected (.error sidecar)')).toBe('pass')
    expect(r.outcome('b4.conf: ts assertion')).toBe('pass')
    expect(r.outcome('b6.conf: matches -expected.json')).toBe('pass')
    expect(r.skipped).toEqual(['b5.conf (not run: not for ts)'])
  })

  it('a fixture with neither a sidecar nor an override fails', () => {
    const r = run({ overrides: {} })
    expect(r.outcome('b4.conf: ts assertion')).toMatch(/no .error or -expected.json sidecar and no ts assertion/)
  })

  it('an override runs on top of the sidecar check', () => {
    const r = run({ overrides: { b4: () => {}, b6: () => expect.fail('override ran') } })
    expect(r.outcome('b6.conf: matches -expected.json + ts assertion')).toMatch(/override ran/)
  })

  it('an override or not-run entry for no fixture fails', () => {
    const r = run({ overrides: { b4: () => {}, zz: () => {} }, notRun: { yy: 'gone' } })
    expect(r.outcome('g2: every override and not-run entry names a fixture')).toMatch(/zz[\s\S]*yy/)
  })

  it('a failing fixture without a gap, and a gap that no longer holds, fail', () => {
    expect(run({ gaps: new Map() }).outcome('b2.conf: matches -expected.json')).toMatch(/failed checks/)
    expect(run({ gaps: new Map([['b1', gap()]]) }).outcome('b1.conf: matches -expected.json (known gap: see KNOWN_GAPS)')).toMatch(
      /listed as a known gap but passes/,
    )
  })

  it('a gap with no fixture: unpublished with fixtureFrom, a failure without', () => {
    const r = run({ gaps: new Map([['b9', gap('o3co/xx.hocon#999')], ['b8', gap()]]) })
    expect(r.skipped).toContain('b9: known gap, fixture not yet published (o3co/xx.hocon#999; r)')
    expect(r.outcome('b8')).toMatch(/fixture is absent, and the entry names no PR/)
  })

  it('a present fixture whose gap still has fixtureFrom warns', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const r = run({ gaps: new Map([['b2', gap('o3co/xx.hocon#999')]]), title: f => `t ${f.id}` })
      expect(r.outcome('t b2 (known gap: see KNOWN_GAPS)')).toBe('pass')
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/known gap b2: fixtureFrom o3co\/xx.hocon#999 is set/))
    } finally {
      warn.mockRestore()
    }
  })

  it('a group whose filters leave no fixture fails, its entries still checked', () => {
    const r = recorder()
    runFixtureGroup(
      {
        group: 'empty',
        label: 'E',
        dir: join(roots.hocon, 'g2'),
        sidecars: false,
        minFixtures: 3,
        fixtures: [],
        check: () => [],
        overrides: { b1: () => {} },
      },
      r.reg,
    )
    expect([...r.tests.keys()]).toEqual([
      'E: fixture directory fetched and not empty (make testdata)',
      'E: found at least 3 fixtures',
      'E: every override and not-run entry names a fixture',
    ])
    expect(r.outcome('E: found at least 3 fixtures')).toMatch(/expected 0 to be greater than or equal to 3/)
    expect(r.outcome('E: every override and not-run entry names a fixture')).toMatch(/b1/)
  })
})
