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
 * The .conf and expected files are fetched by `make testdata` into
 * tests/lightbend/testdata/{hocon,expected}/<group>/ (a group whose directory is
 * missing or empty fails). All groups are hermetic: no environment (fixture-conventions.md
 * HERMETIC_NO_ENV_GROUPS; resolution-model "Runner contract").
 *
 * Runner contract (fixture-conventions.md "resolution-model/"):
 * - `-expected.json`: equality; `.error`: an error of the category its
 *   `Category:` line names (resolution-model §0: CycleError and ResolveError
 *   apart, TypeError, NotResolved, ResolutionLimit, the latter for every
 *   `o3co-limit` case), through the one mapping (tests/_helpers/error-category.ts).
 *   An error that maps to no category (an internal error) never matches.
 * - `*-inner.conf` files are include targets, not cases.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseFile } from '../src/index.js'
import { categoryOf, sidecarCategory } from './_helpers/error-category.js'
import { guardFixtureDir } from './_helpers/fixture-group.js'

const root = fileURLToPath(new URL('./lightbend/testdata/', import.meta.url))

const GROUPS = ['resolution-model', 'resolve-memo', 'stack-override', 'subst-removed-target', 'include-optional-prior']

// A §10.3 limit fixture runs the resolver up to its lookup or weight limit:
// about 0.2–0.7 s alone, but past the 5 s default when the suite shares the
// machine (rv140-limit-dense5 took 5.7 s with four suites in parallel), so it
// gets an explicit budget, as the limit tests in
// issue199-optional-cycle-reentry.test.ts do.
const LIMIT_TIMEOUT = 60_000

function sidecarKind(dir: string, name: string): string | undefined {
  const p = join(dir, `${name}.expectation.md`)
  if (!existsSync(p)) return undefined
  return /^kind:\s*(\S+)/m.exec(readFileSync(p, 'utf8'))?.[1]
}

for (const group of GROUPS) {
  const dir = join(root, 'hocon', group)
  const expDir = join(root, 'expected', group)
  describe(`${group}/ fixtures`, () => {
    guardFixtureDir(group, dir, f => f.endsWith('.conf'))
    guardFixtureDir(`expected/${group}`, expDir)
    if (!existsSync(dir) || !existsSync(expDir)) return
    const cases = readdirSync(dir)
      .filter((f) => f.endsWith('.conf') && !f.endsWith('-inner.conf'))
      .sort()
    it('has cases', () => {
      expect(cases.length).toBeGreaterThan(0)
    })
    for (const f of cases) {
      const name = f.slice(0, -'.conf'.length)
      const jsonPath = join(expDir, `${name}-expected.json`)
      const errorPath = join(expDir, `${name}.error`)
      const load = () => parseFile(join(dir, f), { env: {} })
      const budget = /-limit-/.test(name) ? { timeout: LIMIT_TIMEOUT } : {}
      if (existsSync(jsonPath)) {
        it(name, budget, () => {
          expect(load().toObject()).toEqual(JSON.parse(readFileSync(jsonPath, 'utf8')))
        })
      } else if (existsSync(errorPath)) {
        it(`${name} (error)`, budget, () => {
          // read first: a sidecar without a category is a fault of the fixture
          const want = sidecarCategory(expDir, name)
          if (sidecarKind(dir, name) === 'o3co-limit') expect(want).toBe('ResolutionLimit')
          let err: unknown
          try {
            load()
          } catch (e) {
            err = e
          }
          expect(err, 'expected an error').toBeDefined()
          expect(categoryOf(err), `expected a ${want} error, got ${String(err)}`).toBe(want)
        })
      } else {
        it(`${name} has an expected file`, () => {
          expect.fail(`no ${name}-expected.json or ${name}.error in ${expDir}`)
        })
      }
    }
  })
}
