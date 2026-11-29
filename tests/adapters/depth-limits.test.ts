// The per-format depth limits' edges that the matrix test (which reads plain
// nesting) does not reach: what the YAML scan counts, and where the TOML
// count applies.

import { describe, expect, it } from 'vitest'
import { parseTomlConfig } from '../../src/adapters/toml.js'
import { parseYaml } from '../../src/adapters/yaml.js'
import { ConfigError } from '../../src/errors.js'
import { MAX_TOML_DEPTH, MAX_YAML_DEPTH } from '../../src/internal/depth.js'
import { yamlNesting } from '../../src/internal/yaml-depth.js'
import { nearlyFull } from '../helpers/deep-caller.js'

const TOO_DEEP_YAML = /^yaml: document nested too deeply: more than 80 levels/
const seqs = (n: number, inner: string) => '['.repeat(n) + inner + ']'.repeat(n)

describe('yaml: the scan counts what composing and converting build', () => {
  it('the limit: 80 levels read, 81 is the typed error (in process; the matrix test holds it cold)', () => {
    expect(() => parseYaml(`a: ${seqs(MAX_YAML_DEPTH - 1, '1')}`)).not.toThrow()
    expect(() => parseYaml(`a: ${seqs(MAX_YAML_DEPTH, '1')}`)).toThrow(TOO_DEEP_YAML)
  })
  it('an anchor on a block scalar names it (not the deepest node so far)', () => {
    // were the anchor lost, `*s` would count as deep as `d` (3), giving 5
    expect(yamlNesting('d: [[[1]]]\nx: &s |\n  t\ny: [*s]\n')).toBe(4)
    expect(yamlNesting('x: &s [[[1]]]\nz: &s |\n  t\ny: [*s]\n')).toBe(4)
  })
  it('a pair in a flow sequence is a single-pair mapping (one more level)', () => {
    expect(yamlNesting('a: [k: [k: [k: 1]]]')).toBe(7)
    expect(yamlNesting('a: [? k : [? j : 1]]')).toBe(5)
    expect(yamlNesting('a: [{k: 1}]')).toBe(3) // an explicit mapping is not counted twice
  })
  it('a !!pairs / !!omap item is a mapping, counted once', () => {
    expect(yamlNesting('!!pairs [v: 1]')).toBe(2)
    expect(yamlNesting('!!pairs [{v: 1}]')).toBe(2)
    expect(yamlNesting('!!pairs\n- b\n')).toBe(2)
  })
  it('a !!pairs tag counts however it is spelled; an unresolvable tag counts as one', () => {
    expect(yamlNesting('%TAG !p! tag:yaml.org,2002:\n--- !p!pairs [b]\n')).toBe(2)
    expect(yamlNesting('!<tag:yaml.org,2002:omap> [b]')).toBe(2)
    expect(yamlNesting('!!%70airs [b]')).toBe(2) // an escaped suffix
    expect(yamlNesting('!q!x [b]')).toBe(2) // an undeclared handle might name anything
    // handles as the library reads them: everything up to the last `!`
    expect(yamlNesting('%TAG !a.b! tag:yaml.org,2002:\n--- !a.b!pairs [b]\n')).toBe(2)
    expect(yamlNesting('%TAG !a! x:\n%TAG !a!b! tag:yaml.org,2002:\n--- !a!b!pairs [b]\n')).toBe(2)
    expect(yamlNesting('%TAG ! tag:yaml.org,2002:\n--- !pairs [b]\n')).toBe(2) // the primary handle redefined
    // a verbatim tag is sliced as the library slices it, `>` or not
    expect(yamlNesting('!<tag:yaml.org,2002:pairsX [b]')).toBe(2)
    expect(yamlNesting('!local [b]')).toBe(1)
    expect(yamlNesting('!!seq [b]')).toBe(1)
    // a %TAG directive holds for its own document only
    expect(yamlNesting('%TAG !p! tag:yaml.org,2002:\n--- !p!seq [b]\n...\n--- !p!pairs [b]\n')).toBe(2)
    expect(yamlNesting('%TAG !p! x:\n--- [1]\n...\n%TAG !p! tag:yaml.org,2002:\n--- !p!omap [b]\n')).toBe(2)
    // under %YAML 1.1 the handles carry on into the next document, until a directive
    expect(yamlNesting('%YAML 1.1\n%TAG ! tag:yaml.org,2002:\n--- [1]\n...\n--- !pairs [b]\n')).toBe(2)
    expect(yamlNesting('%YAML 1.1\n%TAG ! tag:yaml.org,2002:\n--- [1]\n--- [2]\n--- !pairs [b]\n')).toBe(2)
    expect(yamlNesting('%TAG ! tag:yaml.org,2002:\n--- [1]\n...\n--- !pairs [b]\n')).toBe(1) // 1.2 resets
    // under 1.1, the next directive starts over from the defaults
    expect(yamlNesting('%YAML 1.1\n%TAG ! tag:yaml.org,2002:\n--- [1]\n...\n%TAG !q! x:\n--- !pairs [b]\n')).toBe(1)
    expect(yamlNesting('%YAML 1.3\n--- !!pairs [b]\n')).toBe(2) // an unsupported version changes nothing here
    expect(yamlNesting('! [b]')).toBe(1) // the non-specific tag
    expect(yamlNesting('!!%E0%A4 [b]')).toBe(2) // an escape that is not UTF-8: unresolvable, so it might be
  })
  it('an alias to an unknown anchor counts as the deepest node so far; an empty document as nothing', () => {
    expect(yamlNesting('d: [[[1]]]\ne: [*nope]\n')).toBe(5)
    expect(yamlNesting('---\n')).toBe(0)
  })
  it.each(['!p!', '!a.b!'])('at the limit, a %TAG-spelled (%s) !!pairs counts its extra level (the boundary)', (handle) => {
    const doc = (outer: number) => `%TAG ${handle} tag:yaml.org,2002:\n---\na: ${seqs(outer, `${handle}pairs [b]`)}\n`
    expect(yamlNesting(doc(MAX_YAML_DEPTH - 3))).toBe(MAX_YAML_DEPTH)
    expect(() => parseYaml(doc(MAX_YAML_DEPTH - 3))).not.toThrow()
    expect(() => parseYaml(doc(MAX_YAML_DEPTH - 2))).toThrow(TOO_DEEP_YAML)
  })
  it('an alias counts as deep as its anchor, or as nothing inside its own anchor (a cycle)', () => {
    expect(yamlNesting(`base: &b ${seqs(5, '1')}\nuse: [*b]\n`)).toBe(7)
    expect(yamlNesting('a: &a [[*a]]')).toBe(3)
    // the cycle adds nothing, though a deeper node came before it
    expect(yamlNesting('d: [[[[[1]]]]]\na: &a [[[[[[*a]]]]]]\n')).toBe(7)
  })
  it('an alias names the latest declaration of its anchor', () => {
    // the inner `&x` (a scalar) supersedes the outer one before `*x`
    const src = `a: &x {b: &x 1, c: ${seqs(70, '1')}}\nd: ${seqs(MAX_YAML_DEPTH - 2, '*x')}\n`
    expect(yamlNesting(src)).toBe(MAX_YAML_DEPTH - 1)
    expect(() => parseYaml(src)).not.toThrow()
  })
  it('an anchor on an empty node stays there', () => {
    const src = `l:\n- &x\n- ${seqs(70, '1')}\nr: ${seqs(MAX_YAML_DEPTH - 2, '*x')}\n`
    expect(yamlNesting(src)).toBe(MAX_YAML_DEPTH - 1)
    expect(() => parseYaml(src)).not.toThrow()
  })
  it('a block structure too deep for the syntax parser is the typed error, not a RangeError', { timeout: 60_000 }, () => {
    // The syntax parser re-enters itself once per level it dedents out of: with
    // little stack left, 3,000 levels exhaust it inside the scan.
    let src = ''
    for (let i = 0; i < 3000; i++) src += `${' '.repeat(i)}a:\n`
    src += 'b: 1\n' // dedents out of every level at once
    for (const used of [0, 0.8]) {
      let err: unknown
      try {
        nearlyFull(() => parseYaml(src), used)
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(ConfigError)
      expect((err as Error).message).toMatch(TOO_DEEP_YAML)
    }
  })
})

describe('toml: the count holds every table and array, root included', () => {
  it('inline nesting is stopped by the library at the same limit', () => {
    const arrays = (levels: number) => `a = ${'['.repeat(levels - 1)}1${']'.repeat(levels - 1)}`
    expect(() => parseTomlConfig(arrays(MAX_TOML_DEPTH))).not.toThrow()
    expect(() => parseTomlConfig(arrays(MAX_TOML_DEPTH + 1))).toThrow(ConfigError)
    expect(() => parseTomlConfig(arrays(MAX_TOML_DEPTH + 1))).toThrow(/^toml: document nested too deeply: more than 200 levels of objects and lists$/)
    expect(() => parseTomlConfig(arrays(MAX_TOML_DEPTH + 2))).toThrow(/^toml: document nested too deeply: more than 200 levels of objects and lists$/) // the library's own stop
  })
  it('table headers count too', () => {
    const header = (levels: number) => `[${Array(levels - 1).fill('a').join('.')}]\nx = 1\n`
    expect(() => parseTomlConfig(header(MAX_TOML_DEPTH))).not.toThrow()
    expect(() => parseTomlConfig(header(MAX_TOML_DEPTH + 1))).toThrow(/^toml: document nested too deeply: more than 200 levels/)
  })
  it('a document quoting the library\'s diagnostic is not mistaken for a depth error', () => {
    let err: unknown
    try {
      parseTomlConfig('x = no # excessively nested\n')
    } catch (e) {
      err = e
    }
    expect(String(err)).not.toMatch(/document nested too deeply/)
  })
})
