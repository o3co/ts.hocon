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
 * - `-expected.json`: equality; `.error`: an error of the category the file
 *   pins (Lightbend's exception class, or the reference model's error kind):
 *   UnresolvedSubstitution (undefined or cyclic), WrongType (a concatenation
 *   type error), ResolutionLimit (§10.3; every `o3co-limit` case), NotResolved.
 *   An internal error never matches.
 * - `pending-step-b` cases (rv121) are skipped until window step (b): their
 *   expected file is the E23 final value. The interim value is pinned in
 *   resolution-model.test.ts.
 * - `*-inner.conf` files are include targets, not cases.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NotResolvedError, ParseError, ResolutionLimitError, ResolveError } from '../src/errors.js'
import { parseFile } from '../src/index.js'
import { guardFixtureDir } from './_helpers/fixture-group.js'

const root = fileURLToPath(new URL('./lightbend/testdata/', import.meta.url))

const GROUPS = ['resolution-model', 'resolve-memo', 'stack-override', 'subst-removed-target', 'include-optional-prior']

/** Cases whose expected file needs window step (b) (E23 rule 1); skipped per the runner contract. */
const PENDING_STEP_B: Record<string, string> = {
  'rv121-e23-x5-pending-step-b':
    'pending E23 window step (b) (resolution-model §6.3); the interim error is pinned in resolution-model.test.ts',
}

type Category = 'UnresolvedSubstitution' | 'WrongType' | 'ResolutionLimit' | 'NotResolved'

/**
 * The category an `.error` file pins: Lightbend's exception class, or the
 * reference model's error kind (the first word of its message).
 */
function errorCategory(text: string): Category {
  const cls = /^Exception class: \S*ConfigException\$(\w+)/m.exec(text)?.[1]
  const kind = cls ?? /^Message: (\w+):/m.exec(text)?.[1]
  if (kind === 'UnresolvedSubstitution' || kind === 'WrongType' || kind === 'ResolutionLimit' || kind === 'NotResolved') {
    return kind
  }
  throw new Error(`unknown error category in expected file: ${text.slice(0, 120)}`)
}

/** Whether ts's error is of the pinned category, and not an internal error. */
function matchesCategory(err: unknown, want: Category): boolean {
  const msg = err instanceof Error ? err.message : ''
  if (/internal:/.test(msg)) return false
  switch (want) {
    case 'ResolutionLimit':
      return err instanceof ResolutionLimitError
    case 'NotResolved':
      return err instanceof NotResolvedError
    case 'WrongType':
      return (err instanceof ResolveError || err instanceof ParseError) && /cannot concatenate/.test(msg)
    case 'UnresolvedSubstitution':
      // An undefined required substitution, or one that is part of a cycle.
      return (
        err instanceof ResolveError &&
        !(err instanceof ResolutionLimitError) &&
        /could not resolve substitution|circular substitution/.test(msg)
      )
  }
}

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
      const pending = PENDING_STEP_B[name]
      if (pending !== undefined) {
        it.skip(`${name} (${pending})`, () => {})
        continue
      }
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
          const want = errorCategory(readFileSync(errorPath, 'utf8'))
          if (sidecarKind(dir, name) === 'o3co-limit') expect(want).toBe('ResolutionLimit')
          let err: unknown
          try {
            load()
          } catch (e) {
            err = e
          }
          expect(err, 'expected an error').toBeDefined()
          expect(matchesCategory(err, want), `expected a ${want} error, got ${String(err)}`).toBe(true)
        })
      } else {
        it(`${name} has an expected file`, () => {
          expect.fail(`no ${name}-expected.json or ${name}.error in ${expDir}`)
        })
      }
    }
  })
}
