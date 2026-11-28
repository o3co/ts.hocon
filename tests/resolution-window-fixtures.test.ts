/**
 * The fixture groups that pin xx.hocon `docs/resolution-model.md` (the #67
 * window), run against the resolver:
 *
 *   resolution-model/       rv001–rv149 (Lightbend-aligned, E23 / o3co, limits)
 *   resolve-memo/           rm01–rm03
 *   stack-override/         so01–so04
 *   subst-removed-target/   rq01–rq40
 *   include-optional-prior/ io01–io20
 *
 * optional-cycle-repeat/ (oc01–oc06) runs in issue199-optional-cycle-reentry
 * and deferred-resolution/ in deferred-resolution-fixtures.
 *
 * The .conf files are tracked under tests/lightbend/testdata/hocon/<group>/;
 * the expected files are fetched by `make testdata` (the block skips when they
 * are absent). All groups are hermetic: no environment (fixture-conventions.md
 * HERMETIC_NO_ENV_GROUPS; resolution-model "Runner contract").
 *
 * Runner contract (fixture-conventions.md "resolution-model/"):
 * - `-expected.json`: equality; `.error`: any error. An `o3co-limit` `.error`
 *   case must fail with the resolution-limit error (§10.3), not another one.
 * - `pending-step-b` cases (rv121) are skipped until window step (b): their
 *   expected file is the E23 final value. The interim value is pinned in
 *   resolution-model.test.ts.
 * - `*-inner.conf` files are include targets, not cases.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ResolutionLimitError } from '../src/errors.js'
import { parseFile } from '../src/index.js'

const root = fileURLToPath(new URL('./lightbend/testdata/', import.meta.url))

const GROUPS = ['resolution-model', 'resolve-memo', 'stack-override', 'subst-removed-target', 'include-optional-prior']

/** Cases whose expected file needs window step (b) (E23 rule 1); skipped per the runner contract. */
const PENDING_STEP_B: Record<string, string> = {
  'rv121-e23-x5-pending-step-b':
    'pending E23 window step (b) (resolution-model §6.3); the interim error is pinned in resolution-model.test.ts',
}

function sidecarKind(dir: string, name: string): string | undefined {
  const p = join(dir, `${name}.expectation.md`)
  if (!existsSync(p)) return undefined
  return /^kind:\s*(\S+)/m.exec(readFileSync(p, 'utf8'))?.[1]
}

for (const group of GROUPS) {
  const dir = join(root, 'hocon', group)
  const expDir = join(root, 'expected', group)
  describe(`${group}/ fixtures`, () => {
    if (!existsSync(expDir)) {
      it.skip('expected files not found — run `make testdata` first', () => {})
      return
    }
    const cases = readdirSync(dir)
      .filter((f) => f.endsWith('.conf') && !f.endsWith('-inner.conf'))
      .sort()
    it('has cases', () => {
      expect(cases.length).toBeGreaterThan(0)
    })
    for (const f of cases) {
      const name = f.slice(0, -'.conf'.length)
      const pending = PENDING_STEP_B[name]
      if (pending !== undefined) {
        it.skip(`${name} (${pending})`, () => {})
        continue
      }
      const jsonPath = join(expDir, `${name}-expected.json`)
      const errorPath = join(expDir, `${name}.error`)
      const load = () => parseFile(join(dir, f), { env: {} })
      if (existsSync(jsonPath)) {
        it(name, () => {
          expect(load().toObject()).toEqual(JSON.parse(readFileSync(jsonPath, 'utf8')))
        })
      } else if (existsSync(errorPath)) {
        it(`${name} (error)`, () => {
          if (sidecarKind(dir, name) === 'o3co-limit') expect(load).toThrow(ResolutionLimitError)
          else expect(load).toThrow()
        })
      } else {
        it(`${name} has an expected file`, () => {
          expect.fail(`no ${name}-expected.json or ${name}.error in ${expDir}`)
        })
      }
    }
  })
}
