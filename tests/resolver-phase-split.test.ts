// tests/resolver-phase-split.test.ts
import { describe, expect, it } from 'vitest'
import { tokenize } from '../src/internal/lexer/lexer.js'
import { parseTokens } from '../src/internal/parser/parser.js'
import { buildTree, resolveTree, containsPlaceholders } from '../src/internal/resolver/resolver.js'
import { Placeholder } from '../src/internal/resolver/resolver.js'
import { Subst } from '../src/internal/resolver/values.js'

function makeOpts(overrides: Partial<Parameters<typeof buildTree>[1]> = {}) {
  return {
    env: {},
    baseDir: undefined,
    readFileSync: (_p: string): string => { throw new Error('no files') },
    ...overrides,
  }
}

function parseStr(input: string) {
  return parseTokens(tokenize(input))
}

describe('buildTree — leaves substitution placeholders', () => {
  it('keeps the substitution on the field\'s stack', () => {
    const ast = parseStr('a = ${b}\nb = 1')
    const tree = buildTree(ast, makeOpts())
    const a = tree.fields.get('a')
    expect(a).toBeDefined()
    expect(a!.stack).toHaveLength(1)
    expect(a!.stack[0]).toBeInstanceOf(Subst)
  })
})

describe('resolveTree — resolves placeholders', () => {
  it('resolves ${b} where b = 1', () => {
    const ast = parseStr('a = ${b}\nb = 1')
    const tree = buildTree(ast, makeOpts())
    const result = resolveTree(tree, makeOpts())
    expect(result.kind).toBe('object')
    if (result.kind !== 'object') return
    const a = result.fields.get('a')
    expect(a).toEqual({ kind: 'scalar', raw: '1', valueType: 'number' })
  })
})

describe('resolveTree — allowUnresolved keeps placeholder', () => {
  it('leaves a placeholder in place when allowUnresolved=true', () => {
    const ast = parseStr('a = ${missing}')
    const tree = buildTree(ast, makeOpts())
    // allowUnresolved=true, useSystemEnvironment=false → no env lookup, no throw
    const result = resolveTree(tree, makeOpts({ allowUnresolved: true, useSystemEnvironment: false }))
    expect(result.kind).toBe('object')
    if (result.kind !== 'object') return
    const a = result.fields.get('a')
    // The unresolved value survives into the output map as a placeholder
    expect(a).toBeInstanceOf(Placeholder)
  })
})

describe('containsPlaceholders', () => {
  it('returns true for unresolved tree, false for resolved tree', () => {
    const ast = parseStr('a = ${b}\nb = 1')
    const tree = buildTree(ast, makeOpts())
    expect(containsPlaceholders(tree)).toBe(true)
    const trivialTree = buildTree(parseStr('x = 1'), makeOpts())
    expect(containsPlaceholders(trivialTree)).toBe(false)
  })
})
