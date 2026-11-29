// tests/env-var-list.test.ts
//
// S13c — env-var list expansion conformance: every fixture in
// testdata/hocon/env-var-list/ (tests/_helpers/fixture-group.ts), with its
// `.env` sidecar as the environment (tests/lightbend/env-sidecar.ts; ev12c has
// none and routes through the native Lightbend path, xx.hocon#22).
//   <name>.error → parse/resolve throws ResolveError
//   <name>-expected.json → toObject() matches the JSON
// `*-inner.conf` files are include targets, not fixtures.
//
// Test env injection: parse(input, { env }) ONLY — process.env is never mutated.

import { describe, it, expect } from 'vitest'
import { join } from 'node:path'
import { parse } from '../src/index.js'
import { ResolveError } from '../src/errors.js'
import { parseEnvSidecar } from './lightbend/env-sidecar.js'
import { listFixtures, runFixtureGroup, sidecarFailures } from './_helpers/fixture-group.js'

describe('S13c — env-var list expansion conformance (env-var-list)', () => {
  runFixtureGroup({
    group: 'env-var-list',
    minFixtures: 15,
    fixtures: listFixtures('env-var-list', { skipFile: file => file.endsWith('-inner.conf') }),
    check: f =>
      sidecarFailures(
        f,
        // ev11 uses include — baseDir is the fixture directory.
        () => parse(f.text(), { env: parseEnvSidecar(join(f.dir, `${f.id}.env`)), baseDir: f.dir }).toObject(),
        e => e instanceof ResolveError,
      ),
  })

  // Cache disambiguation regression: `${X}` and `${X[]}` resolve via different
  // code paths and may produce different values. They MUST occupy distinct cache
  // slots — otherwise whichever resolves first poisons the cache for the other.
  // Discovered via multi-agent-review on rs.hocon S13c branch (Codex Critical C1);
  // verified to affect ts.hocon as well. Pinned in both directions.
  it('S13c cache: `${X}` then `${X[]}` produce distinct cached values', () => {  // eslint-disable-line no-template-curly-in-string
    const r = parse('a = ${X}\nb = ${X[]}', {  // eslint-disable-line no-template-curly-in-string
      env: { X: 'scalar-val', X_0: 'a', X_1: 'b' },
    })
    expect(r.toObject()).toEqual({ a: 'scalar-val', b: ['a', 'b'] })
  })

  it('S13c cache: `${X[]}` then `${X}` produce distinct cached values', () => {  // eslint-disable-line no-template-curly-in-string
    const r = parse('a = ${X[]}\nb = ${X}', {  // eslint-disable-line no-template-curly-in-string
      env: { X: 'scalar-val', X_0: 'a', X_1: 'b' },
    })
    expect(r.toObject()).toEqual({ a: ['a', 'b'], b: 'scalar-val' })
  })

})
