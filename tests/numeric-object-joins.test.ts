// tests/numeric-object-joins.test.ts
// resolution-model §1.3 rule 0: an object next to a list is converted at that
// join, also when it holds a substitution, so the next object does not merge
// into it. Every value is Lightbend 1.4.10's.
import { describe, expect, it } from 'vitest'
import { ResolveError, parse } from '../src/index.js'

const CASES: Record<string, unknown> = {
  '[0] {0 = ${v}} {0 = 2}': [0, 1, 2],
  '[0] {0 = ${v}} {1 = 2} {0 = 3}': [0, 1, 2, 3],
  '[0] {0 = ${?no}} {0 = 2}': [0, 2],
  '[0] {0 = {k = ${v}}} {0 = {j = 2}}': [0, { k: 1 }, { j: 2 }],
  '{0 = ${v}} [0] {0 = 2}': [1, 0, 2],
  '{0 = ${v}} {0 = 2} [0]': [2, 0], // two objects side by side merge first
  '${l} {0 = ${v}} {0 = 2}': [7, 2],
  // an index key assigned twice: its value is known only when it is resolved
  '[0] {0 = 1, 0 = ${?no}} {0 = 2}': [0, 1, 2],
  '[0] {0 = 1, 0 = ${?no}} {0 = 2} {0 = 3}': [0, 1, 2, 3],
  '[0] {0 = 1, 0 = ${?no}} {0 = ${?no}}': [0, 1],
  '[0] {0 = 1, 0 = ${?no}} {0 = 2, 0 = ${?no}} {0 = 3} {0 = 4}': [0, 1, 2, 3, 4],
  '{0 = 1, 0 = ${?no}} [0] {0 = 2}': [1, 0, 2],
  '[0] {0 = 1, 0 = ${?no}} [5] {0 = 2}': [0, 1, 5, 2],
}

describe('an object with a substitution next to a list (§1.3 rule 0)', () => {
  for (const [text, want] of Object.entries(CASES)) {
    it(text, () => {
      expect(parse(`v = 1\nl = [7]\na = ${text}\n`).toObject()).toMatchObject({ a: want })
    })
  }

  it('without an index key it is a type error, whatever follows', () => {
    expect(() => parse('v = 1\na = [0] {k = ${v}} {0 = 2}\n')).toThrow(ResolveError)
    expect(() => parse('v = 1\na = {k = ${v}} [0]\n')).toThrow(ResolveError)
    expect(() => parse('v = 1\na = [0] {0 = 1, 0 = ${?no}} {k = 1}\n')).toThrow(ResolveError)
  })
})
