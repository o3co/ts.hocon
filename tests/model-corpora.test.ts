// Copyright 2026 1o1 Co. Ltd.
// SPDX-License-Identifier: Apache-2.0
//
// tests/model-corpora.test.ts
// xx.hocon's model corpora (testdata/model-corpora/, fetched by `make testdata`
// into tests/testdata/model-corpora/): every record of every shard of both
// sets, in strict and allowUnresolved mode, compared with the reference
// model's outcome as each set's README says (tests/_helpers/model-corpora-runner.ts).

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RECORD_FIELDS, errorCategory, keptForm, parseOrderedJson, readRecord, recordDigest, recordFailures, setShards, shardRecords, showJson } from './_helpers/model-corpora-runner.js'
import type { CorpusRecord } from './_helpers/model-corpora-runner.js'
import { Concat, Missing, Partial, Scalar } from '../src/internal/resolver/values.js'
import { ResolveError } from '../src/errors.js'
import type { Val } from '../src/internal/resolver/values.js'
import { gapVerdict, missingMessage, planGapCases } from './_helpers/known-gaps.js'
import type { FailureKind, KnownGap } from './_helpers/known-gaps.js'
import { STEP_B_PR, STEP_B_RECORDS } from './_helpers/step-b-records.js'

const ROOT = fileURLToPath(new URL('./testdata/model-corpora', import.meta.url))

// ── Per-impl known gaps ───────────────────────────────────────────────────────
// Typed known gaps (tests/_helpers/known-gaps.ts), by record name: a listed
// record must fail with exactly the checks its entry lists, each with its kind
// (`strict outcome`, `allowUnresolved keptForm`, `allowUnresolved getter a.b`,
// …). None: ts.hocon gives the model's outcome on every record.
const KNOWN_GAPS: ReadonlyMap<string, KnownGap> = new Map()

// ── Pre-step-(b) records (o3co/xx.hocon#188 not merged) ───────────────────────
// xx.hocon#188 changes the expected outcome of the records in STEP_B_RECORDS
// (tests/_helpers/step-b-records.ts), and ts.hocon implements its rule. A
// record in its #188 form is an ordinary record and must pass. A record in its
// pre-#188 form is a typed gap of the kind below: it must fail with exactly the
// failures its row lists, and passing fails the run. Any other form fails.
// Pre-#188 state: removed by a follow-up PR once xx.hocon#188 merges.
const STEP_B_KIND = 'pre-step-(b) record (xx#188 not merged)'

type StepBRow = { readonly pre: string; readonly post: string; readonly failures: readonly string[] }
const STEP_B: ReadonlyMap<string, StepBRow> = new Map(STEP_B_RECORDS.map(([name, pre, post, failures]) => [name, { pre, post, failures }]))

/**
 * The gap a record runs with: its KNOWN_GAPS entry, or for a step-(b) record
 * in its pre-#188 form the typed gap of STEP_B_KIND. `form` says which form a
 * step-(b) record has; `problem` is set when it has neither.
 */
function gapFor(record: CorpusRecord, table: ReadonlyMap<string, StepBRow> = STEP_B): { gap?: KnownGap; form?: 'pre' | 'post'; problem?: string } {
  const row = table.get(record.name)
  if (row === undefined) return { gap: KNOWN_GAPS.get(record.name) }
  const digest = recordDigest(record)
  if (digest === row.post) return { gap: KNOWN_GAPS.get(record.name), form: 'post' }
  if (digest === row.pre) {
    const failures = row.failures.map(f => {
      const i = f.lastIndexOf(': ')
      return { check: f.slice(0, i), kind: f.slice(i + 2) as FailureKind }
    })
    return { gap: { reason: `${STEP_B_KIND}: ${STEP_B_PR} gives E23 rule 1's outcome, which ts.hocon implements`, failures }, form: 'pre' }
  }
  return { problem: `digest ${digest} is neither the pre-#188 form (${row.pre}) nor the #188 form (${row.post}) of this record` }
}

const SETS = Object.keys(RECORD_FIELDS)

describe('model corpora', () => {
  it('the fetched tree holds exactly the sets this runner knows', () => {
    let dirs: string[]
    try {
      dirs = readdirSync(ROOT, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()
    } catch {
      throw new Error(`${ROOT} is missing: run \`make testdata\``)
    }
    expect(dirs).toEqual([...SETS].sort())
  })

  // Every set's shards and records, read before any runs: a gap naming a
  // record no shard has fails the run (no PR adds records to these sets).
  const shards = SETS.flatMap(set => {
    const dir = join(ROOT, set)
    return setShards(dir).map(shard => ({ set, shard, records: shardRecords(set, dir, shard) }))
  })
  const names = shards.flatMap(s => s.records.map(r => r.name))
  // A gap is keyed by record name across both sets, so a name is one record.
  it('every record name is unique across the sets', () => {
    const seen = new Set<string>()
    expect(names.filter(n => seen.size === seen.add(n).size)).toEqual([])
  })
  // No PR adds a record here, so a gap never sets `fixtureFrom`, and a gap
  // whose record is absent fails.
  const { missing } = planGapCases(names, KNOWN_GAPS)
  it('every known gap names a published record and no PR', () => {
    expect([...KNOWN_GAPS].filter(([, gap]) => gap.fixtureFrom !== undefined)
      .map(([name, gap]) => `${name}: fixtureFrom ${gap.fixtureFrom} does not apply to the model corpora — remove it`)).toEqual([])
    expect(missing.map(({ name, gap }) => missingMessage(name, gap))).toEqual([])
  })

  // The step-(b) table names published sibling-set records, each once, none
  // also in KNOWN_GAPS; and the fetched corpus holds all of them in one form
  // (pre-#188 on xx.hocon main, #188 once it merges), never a mix.
  it(`every ${STEP_B_KIND} is published, once, in one form across the corpus`, () => {
    const sibling = new Map(shards.filter(s => s.set === 'sibling-set').flatMap(s => s.records.map(r => [r.name, r] as const)))
    expect(STEP_B.size).toBe(STEP_B_RECORDS.length)
    expect([...STEP_B.keys()].filter(n => !sibling.has(n) || KNOWN_GAPS.has(n))).toEqual([])
    const forms = new Map<string, number>()
    for (const name of STEP_B.keys()) {
      const { form, problem } = gapFor(sibling.get(name)!)
      const k = form ?? `other (${problem})`
      forms.set(k, (forms.get(k) ?? 0) + 1)
    }
    expect([...forms.keys()].length, `forms: ${JSON.stringify([...forms])}`).toBe(1)
    expect([...forms.keys()][0]).toMatch(/^(pre|post)$/)
  })

  for (const { set, shard, records } of shards) {
    it(`${set}/${shard}: ${records.length} records, both modes`, { timeout: 600_000 }, () => {
      const bad: string[] = []
      for (const record of records) {
        const { gap, problem } = gapFor(record)
        const verdict = problem ?? gapVerdict(gap, recordFailures(record))
        if (verdict !== undefined) bad.push(`${record.name}: ${verdict}`)
      }
      expect(bad, `${bad.length} of ${records.length} records in ${set}/${shard} differ from the model`).toEqual([])
    })
  }
})

// ── The runner's guards, on synthetic sets ───────────────────────────────────

const record = (fields: Record<string, unknown>): string => JSON.stringify({
  name: 'f_0001', family: 'f', document: 'a = 1\n',
  strict: { outcome: 'value', value: { a: 1 } },
  allowUnresolved: { outcome: 'value', isResolved: true, getters: { a: { value: 1 } }, keptForm: { a: 1 }, keptWeight: 2 },
  ...fields,
})

describe('model corpora runner guards', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ts-hocon-model-corpora-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const readme = (n: number) => writeFileSync(join(dir, 'README.md'), `- \`<family>.jsonl\`: one JSON object per line (${n} families: f).\n`)

  it('a missing or empty set fails', () => {
    expect(() => setShards(join(dir, 'absent'))).toThrow(/is missing/)
    readme(1)
    expect(() => setShards(dir)).toThrow(/no <family>.jsonl shard/)
  })

  it('a README that does not say how many families fails', () => {
    writeFileSync(join(dir, 'README.md'), 'no count\n')
    writeFileSync(join(dir, 'f.jsonl'), `${record({})}\n`)
    expect(() => setShards(dir)).toThrow(/does not say how many families/)
  })

  it('a shard short of the README fails', () => {
    readme(2)
    writeFileSync(join(dir, 'f.jsonl'), `${record({})}\n`)
    expect(() => setShards(dir)).toThrow(/README says 2 families, the directory has 1 shards/)
    readme(1)
    expect(setShards(dir)).toEqual(['f.jsonl'])
  })

  it('an empty shard fails', () => {
    writeFileSync(join(dir, 'f.jsonl'), '')
    expect(() => shardRecords('concat-join-set', dir, 'f.jsonl')).toThrow(/is empty/)
  })

  it('a record with an unknown field, an unknown category or another family fails, naming the record', () => {
    expect(readRecord('concat-join-set', 'f', record({})).problems).toEqual([])
    expect(readRecord('concat-join-set', 'f', record({ extra: 1 })).problems).toEqual(['unknown field "extra"'])
    expect(readRecord('concat-join-set', 'f', record({ lbStatus: {} })).problems).toEqual(['unknown field "lbStatus"'])
    expect(readRecord('concat-join-set', 'f', record({ strict: { outcome: 'error', category: 'Other' } })).problems)
      .toEqual(['strict: unknown category "Other"'])
    expect(readRecord('concat-join-set', 'f', record({ strict: { outcome: 'value', value: 1, extra: 1 } })).problems)
      .toEqual(['strict: a value has fields ["outcome","value","extra"], not outcome and value'])
    expect(readRecord('concat-join-set', 'g', record({})).problems).toEqual(['family "f" is not its shard\'s (g)'])
    writeFileSync(join(dir, 'f.jsonl'), `${record({})}\n${record({ name: 'f_0002', extra: 1 })}\n`)
    expect(() => shardRecords('concat-join-set', dir, 'f.jsonl')).toThrow(/f.jsonl line 2: unknown field "extra"/)
  })

  it('reads JSON strictly: keys in order, nothing malformed', () => {
    expect(showJson(parseOrderedJson(' {"b": [1, {}, []], "0": "\\u0041", "a": {"x": null, "y": true}} '))).toBe('{"b":[1,{},[]],"0":"A","a":{"x":null,"y":true}}')
    for (const [bad, why] of [
      ['{1: 2}', 'expected a key'], ['{"a" 1}', 'expected ":"'], ['{"a": 1, "a": 2}', 'duplicate key "a"'],
      ['{"a": 1 "b"}', 'expected "," or "}"'], ['[1 2]', 'expected "," or "]"'], ['[nope]', 'unexpected token'],
      ['"open', 'unterminated string'], ['1 2', 'trailing text'],
    ] as const) expect(() => parseOrderedJson(bad), bad).toThrow(why)
  })

  it('a record or mode of the wrong shape fails, saying what is wrong', () => {
    const problems = (fields: Record<string, unknown>, set = 'concat-join-set') => readRecord(set, 'f', record(fields)).problems
    const au = (o: Record<string, unknown>) => problems({ allowUnresolved: { outcome: 'value', isResolved: true, getters: {}, keptForm: {}, keptWeight: 1, ...o } })
    expect(readRecord('concat-join-set', 'f', '{').problems[0]).toMatch(/^not JSON/)
    expect(readRecord('concat-join-set', 'f', '[]').problems).toEqual(['not a JSON object'])
    expect(problems({}, 'other-set')).toEqual(['unknown set other-set'])
    expect(problems({}, 'sibling-set')).toEqual(['missing field "lbStatus"'])
    expect(problems({ name: 1, document: 2 })).toEqual(['name is not a string', 'document is not a string'])
    expect(problems({ strict: 1 })).toEqual(['strict is not an object'])
    expect(problems({ strict: { outcome: 'error' } })).toEqual(['strict: an error has fields ["outcome"], not outcome and category'])
    expect(problems({ strict: { outcome: 'maybe' } })).toEqual(['strict: unknown outcome "maybe"'])
    expect(problems({ allowUnresolved: { outcome: 'value' } })[0]).toMatch(/^allowUnresolved: a value has fields \["outcome"\]/)
    expect(au({ isResolved: 1, keptWeight: 1.5 })).toEqual(['allowUnresolved: isResolved is not a boolean', 'allowUnresolved: keptWeight is not an integer'])
    expect(au({ getters: [] })).toEqual(['allowUnresolved: getters is not an object'])
    expect(au({ getters: { a: { error: 'Missing' }, b: { missing: false }, c: { value: 1, missing: true } } })).toHaveLength(3)
  })

  it('maps ts.hocon to the corpora at the boundary', () => {
    expect(keptForm(new Partial([new Scalar('1', 'number', false), new Scalar('null', 'null', false)]))).toEqual(new Map([['$merge', [1, null]]]))
    expect(keptForm(new Concat([new Scalar('true', 'boolean', false)], []))).toEqual(new Map([['$concat', [true]]]))
    expect(keptForm(new Missing() as unknown as Val)).toEqual(new Map([['$other', 'Missing']]))
    expect(errorCategory(new Error('other'))).toBeUndefined()
    // The category is read from the start of the message, never from the keys in it.
    expect(errorCategory(new ResolveError('could not resolve substitution: ${"part of a cycle"}', 'k', 1, 1))).toBe('ResolveError')
    expect(errorCategory(new ResolveError('internal: circular substitution: ${a}', 'k', 1, 1))).toBeUndefined()
    const err = readRecord('concat-join-set', 'f', record({ document: 'a = {\n', strict: { outcome: 'error', category: 'ResolveError' } })).record!
    expect(recordFailures(err).map(f => `${f.check}: ${f.kind}: ${f.detail.split(' (')[0]}`)).toEqual([
      'strict category: wrong-error: want ResolveError, got parse',
      'allowUnresolved outcome: threw: want a value, got parse',
    ])
    const value = readRecord('concat-join-set', 'f', record({ strict: { outcome: 'error', category: 'ResolveError' } })).record!
    expect(recordFailures(value).map(f => `${f.check}: ${f.kind}`)).toEqual(['strict outcome: no-error'])
    // A getter on a null: the string getter's error is none of the probe's outcomes.
    const nul = readRecord('concat-join-set', 'f', record({
      document: 'a = null\n', strict: { outcome: 'value', value: { a: null } },
      allowUnresolved: { outcome: 'value', isResolved: true, getters: { a: { value: null } }, keptForm: { a: null }, keptWeight: 2 },
    })).record!
    expect(recordFailures(nul).map(f => `${f.check}: ${f.kind}`)).toEqual(['allowUnresolved getter a: threw'])
  })

  it('a record matching the model passes; one that does not fails with typed checks', () => {
    const ok = readRecord('concat-join-set', 'f', record({})).record!
    expect(recordFailures(ok)).toEqual([])
    const off = readRecord('concat-join-set', 'f', record({
      document: 'b = 2\na = 1\n',
      strict: { outcome: 'value', value: { a: 1, b: 2 } },
    })).record!
    expect(recordFailures(off).map(f => `${f.check}: ${f.kind}`)).toEqual([
      'strict value: wrong-value', // key order is compared
      'allowUnresolved keptForm: wrong-value',
      'allowUnresolved keptWeight: wrong-value',
    ])
    const err = readRecord('concat-join-set', 'f', record({ document: 'a = ${b}\n' })).record!
    expect(recordFailures(err).map(f => `${f.check}: ${f.kind}`)).toEqual([
      'strict outcome: threw',
      'allowUnresolved isResolved: wrong-value',
      'allowUnresolved getter a: wrong-value',
      'allowUnresolved keptForm: wrong-value',
    ])
  })

  it('a record past its time budget is stopped and fails', () => {
    const long = Array.from({ length: 20_000 }, (_, i) => `k${i} = \${?k${i + 1}} [${i}]`).join('\n')
    const r = readRecord('concat-join-set', 'f', record({ document: long })).record!
    expect(recordFailures(r, 1).map(f => `${f.check}: ${f.kind}`)).toEqual(['strict time: timed-out', 'allowUnresolved time: timed-out'])
  })

  it(`a ${STEP_B_KIND}: the #188 form must pass, the pre-#188 form must fail as listed, any other form fails`, () => {
    const pre = readRecord('concat-join-set', 'f', record({ strict: { outcome: 'error', category: 'CycleError' } })).record!
    const post = readRecord('concat-join-set', 'f', record({})).record!
    const table = new Map([['f_0001', { pre: recordDigest(pre), post: recordDigest(post), failures: ['strict outcome: no-error'] }]])
    // The #188 form is an ordinary record: no gap, and it passes.
    expect(gapFor(post, table)).toEqual({ gap: undefined, form: 'post' })
    expect(gapVerdict(gapFor(post, table).gap, recordFailures(post))).toBeUndefined()
    // The pre-#188 form fails exactly as listed.
    const g = gapFor(pre, table)
    expect(g.form).toBe('pre')
    expect(g.gap!.reason).toMatch(/^pre-step-\(b\) record \(xx#188 not merged\)/)
    expect(gapVerdict(g.gap, recordFailures(pre))).toBeUndefined()
    // A pre-#188 form that passes fails the run; so does one failing otherwise.
    expect(gapVerdict(g.gap, [])).toMatch(/listed as a known gap but passes — remove the entry/)
    expect(gapVerdict(g.gap, [{ check: 'strict outcome', kind: 'threw', detail: '' }])).toMatch(/known gap differs from its entry/)
    // A third form (another expected outcome) fails.
    const other = readRecord('concat-join-set', 'f', record({ strict: { outcome: 'error', category: 'ResolveError' } })).record!
    expect(gapFor(other, table).problem).toMatch(/^digest [0-9a-f]{16} is neither the pre-#188 form/)
    // lbStatus is not compared, so it is not in the digest.
    const lb = (status: unknown) => readRecord('sibling-set', 'f', record({ lbStatus: status })).record!
    expect(recordDigest(lb({ strict: 'agrees' }))).toBe(recordDigest(lb({ strict: 'pending:step-b' })))
  })

  it('a gap whose record passes fails the run', () => {
    const ok = readRecord('concat-join-set', 'f', record({})).record!
    const gap: KnownGap = { reason: 'synthetic', failures: [{ check: 'strict value', kind: 'wrong-value' }] }
    expect(gapVerdict(gap, recordFailures(ok))).toMatch(/listed as a known gap but passes — remove the entry/)
  })

  it('reads keys in their order, integer-like keys too', () => {
    const r = readRecord('concat-join-set', 'f', record({
      document: 'b = 1\n"1" = 2\n"0" = 3\n',
      strict: { outcome: 'value', value: { b: 1 } },
    })).record!
    // The expected value {"b":1} misses keys; a JS object would also list "0" before "1".
    expect(recordFailures(r)[0]!.detail).toMatch(/got \{"b":1,"1":2,"0":3\}/)
  })
})
