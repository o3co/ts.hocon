// Every reader's depth limit holds from a caller that has used 80% of the
// stack, in a fresh process (cold: nothing compiled yet), on whatever host
// runs this — CI runs it on ubuntu, macos and windows × Node 22 / 24 / 26.
// The limit parses and one more level is the reader's typed error, so a
// runtime that gives the readers less stack fails here, not in production.
//
// The HOCON parser walks on an explicit stack, so its limit is the value
// bound, MAX_VALUE_DEPTH. Each format decoder has its own measured limit
// (internal/depth.ts).

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { build } from 'tsup'
import {
  MAX_JSON5_DEPTH,
  MAX_JSONC_DEPTH,
  MAX_TOML_DEPTH,
  MAX_VALUE_DEPTH,
  MAX_YAML_DEPTH,
} from '../src/internal/depth.js'

const OUT = join(process.cwd(), 'node_modules/.cache/ts-hocon-parse-depth')
const ENTRY = join(OUT, 'entry.ts')

beforeAll(async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs')
  mkdirSync(OUT, { recursive: true })
  const src = (p: string) => JSON.stringify(join(process.cwd(), 'src', p))
  writeFileSync(ENTRY, [
    `export { parse } from ${src('index.ts')}`,
    `export { parseJson5 } from ${src('adapters/json5.ts')}`,
    `export { parseJsonc } from ${src('adapters/jsonc.ts')}`,
    `export { parseTomlConfig } from ${src('adapters/toml.ts')}`,
    `export { parseYaml } from ${src('adapters/yaml.ts')}`,
  ].join('\n'))
  await build({
    config: false, entry: { readers: ENTRY }, outDir: OUT, format: ['esm'], outExtension: () => ({ js: '.mjs' }),
    dts: false, silent: true, splitting: false, sourcemap: false, clean: false, platform: 'node', target: 'node22',
  })
}, 120_000)

// The child measures its own stack with `go`, whose frames are pinned
// (%NeverOptimizeFunction: the capacity and the 80% are in the same units),
// uses 80% of it, then reads a document `n` levels deep (objects and lists,
// the root included).
const CHILD = `
const m = await import(process.env.READERS)
const n = Number(process.env.N)
const go = (k, fn) => (k === 0 ? fn() : go(k - 1, fn));
%NeverOptimizeFunction(go)
let lo = 0, hi = 1 << 20
while (hi - lo > 64) { const mid = (lo + hi) >> 1; try { go(mid, () => 0); lo = mid } catch { hi = mid } }
const rep = (s, k) => s.repeat(Math.max(0, k))
const docs = {
  'hocon objects': () => m.parse(rep('a { ', n - 1) + 'x = 1' + rep(' }', n - 1), { env: {} }),
  'hocon {"a":…}': () => m.parse(rep('{"a":', n) + '1' + rep('}', n), { env: {} }),
  'hocon arrays': () => m.parse('a = ' + rep('[', n - 1) + '1' + rep(']', n - 1), { env: {} }),
  'hocon mixed': () => { let s = '1'; for (let i = 1; i < n; i++) s = i % 2 ? '[' + s + ']' : '{a = ' + s + '}'; return m.parse('a = ' + s, { env: {} }) },
  'json5 objects': () => m.parseJson5(rep('{"a":', n) + '1' + rep('}', n)),
  'json5 arrays': () => m.parseJson5('{"a":' + rep('[', n - 1) + '1' + rep(']', n - 1) + '}'),
  'jsonc objects': () => m.parseJsonc(rep('{"a":', n) + '1' + rep('}', n)),
  'jsonc arrays': () => m.parseJsonc('{"a":' + rep('[', n - 1) + '1' + rep(']', n - 1) + '}'),
  'toml inline tables': () => m.parseTomlConfig('a = ' + rep('{a = ', n - 1) + '1' + rep('}', n - 1)),
  'toml arrays': () => m.parseTomlConfig('a = ' + rep('[', n - 1) + '1' + rep(']', n - 1)),
  'yaml flow maps': () => m.parseYaml(rep('{a: ', n) + '1' + rep('}', n)),
  'yaml flow seqs': () => m.parseYaml('a: ' + rep('[', n - 1) + '1' + rep(']', n - 1)),
  // a pair in a flow sequence is a single-pair mapping: two levels per [k: …]
  'yaml flow-seq pairs': () => m.parseYaml('a: ' + ((n - 1) % 2 ? '[' : '') + rep('[k: ', (n - 1) >> 1) + '1' + rep(']', (n - 1) >> 1) + ((n - 1) % 2 ? ']' : '')),
  'yaml block maps': () => { let s = ''; for (let i = 0; i < n - 1; i++) s += ' '.repeat(i) + 'a:\\n'; return m.parseYaml(s + ' '.repeat(n - 1) + 'x: 1\\n') },
}
try { go(Math.floor(lo * 0.8), docs[process.env.SHAPE]); console.log('ok') } catch (e) { console.log(e.constructor.name + ': ' + e.message) }
`
const read = (shape: string, n: number): string => {
  const r = spawnSync(process.execPath, ['--allow-natives-syntax', '--input-type=module', '-e', CHILD], {
    env: { ...process.env, READERS: pathToFileURL(join(OUT, 'readers.mjs')).href, SHAPE: shape, N: String(n) },
    encoding: 'utf8',
  })
  return r.stdout.trim() || `exit ${r.status}: ${r.stderr.slice(0, 300)}`
}

const LIMITS: Array<readonly [string, number, RegExp]> = [
  ['hocon objects', MAX_VALUE_DEPTH, /^ParseError: document nested too deeply: more than 3000 levels/],
  ['hocon {"a":…}', MAX_VALUE_DEPTH, /^ParseError: document nested too deeply: more than 3000 levels/],
  ['hocon arrays', MAX_VALUE_DEPTH, /^ParseError: document nested too deeply: more than 3000 levels/],
  ['hocon mixed', MAX_VALUE_DEPTH, /^ParseError: document nested too deeply: more than 3000 levels/],
  ['json5 objects', MAX_JSON5_DEPTH, /^ConfigError: json5: .*document nested too deeply: more than 3000 levels/],
  ['json5 arrays', MAX_JSON5_DEPTH, /^ConfigError: json5: .*document nested too deeply: more than 3000 levels/],
  ['jsonc objects', MAX_JSONC_DEPTH, /^ConfigError: jsonc: document nested too deeply: more than 3000 levels/],
  ['jsonc arrays', MAX_JSONC_DEPTH, /^ConfigError: jsonc: document nested too deeply: more than 3000 levels/],
  ['toml inline tables', MAX_TOML_DEPTH, /^ConfigError: toml: document nested too deeply: more than 200 levels/],
  ['toml arrays', MAX_TOML_DEPTH, /^ConfigError: toml: document nested too deeply: more than 200 levels/],
  ['yaml flow maps', MAX_YAML_DEPTH, /^ConfigError: yaml: document nested too deeply: more than 80 levels/],
  ['yaml flow seqs', MAX_YAML_DEPTH, /^ConfigError: yaml: document nested too deeply: more than 80 levels/],
  ['yaml flow-seq pairs', MAX_YAML_DEPTH, /^ConfigError: yaml: document nested too deeply: more than 80 levels/],
  ['yaml block maps', MAX_YAML_DEPTH, /^ConfigError: yaml: document nested too deeply: more than 80 levels/],
]

describe("every reader's depth limit holds with 80% of the stack used, cold", () => {
  for (const [shape, limit, tooDeep] of LIMITS) {
    it(`${shape}: ${limit} levels read; ${limit + 1} is the typed error`, { timeout: 120_000 }, () => {
      expect(read(shape, limit)).toBe('ok')
      expect(read(shape, limit + 1)).toMatch(tooDeep)
    })
  }
})
