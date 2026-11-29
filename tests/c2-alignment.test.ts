// xx.hocon#167 (C2): what the fixtures and the sibling gate do not hold.

import { describe, expect, it } from 'vitest'
import { parse } from '../src/index.js'
import { nearlyFull } from './helpers/deep-caller.js'

describe('fix158: binding the look-back view below a raw restricted leaf', () => {
  // A look-back mapping 2,200 levels below the leaf `a.x`: binding walks
  // every level, and must not nest the engine's stack while doing so.
  const doc = (levels: number) => {
    let inner = 'k = 1\nk = ${b}'
    for (let i = 0; i < levels; i++) inner = `c { ${inner} }`
    return `a.x { 0 = 2\n${inner} }\nb = \${a.x} [1]\n`
  }
  it('gives the same outcome from a shallow and a deep caller', { timeout: 120_000 }, () => {
    const outcome = () => {
      const c = parse(doc(2200), { env: {} })
      return JSON.stringify(c.getList('b'))
    }
    const shallow = outcome()
    expect(shallow).toBe('[2,1]')
    expect(nearlyFull(outcome)).toBe(shallow)
  })
})
