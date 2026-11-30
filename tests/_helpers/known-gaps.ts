// Copyright 2026 1o1 Co. Ltd.
// SPDX-License-Identifier: Apache-2.0
//
// tests/_helpers/known-gaps.ts
// Typed known gaps for the xx.hocon fixture runners.
//
// A runner turns each check of a fixture into a Failure when it does not hold.
// A fixture with no known gap must have none. A fixture listed as a known gap
// must fail with exactly the failures its entry lists, each with its kind:
// - a failure the entry does not list, or one of another kind, fails the run;
// - a listed failure that no longer occurs fails the run ("remove it"), and so
//   does a listed fixture that passes ("remove the entry").
//
// A gap may name a fixture the corpus does not have yet: its entry names the
// xx.hocon PR that adds it (`fixtureFrom`). Such a gap is "not yet published":
// it is neither a pass nor a fail. The runner reports it as a skipped test, and
// the gap becomes an ordinary typed gap as soon as `make testdata` fetches the
// fixture. An absent fixture whose entry names no PR (a misspelt name, a
// fixture the corpus removed) fails the run. A present fixture whose entry
// still names its PR is a stale marker: the runner warns (it does not fail,
// so develop stays green when the PR merges) until the marker is removed.

/**
 * How a check failed:
 * - `threw`: a value was expected and the reader raised an error;
 * - `wrong-value`: the reader gave a value other than the expected one;
 * - `no-error`: an error was expected and the reader gave a value;
 * - `wrong-error`: an error was expected and the reader raised another kind;
 * - `timed-out`: the check ran past its time budget and was stopped.
 */
export type FailureKind = 'threw' | 'wrong-value' | 'no-error' | 'wrong-error' | 'timed-out'

/**
 * One failed check. `check` names what was checked and with which reader
 * (`a expectInt via getNumber`, `parse`, `json`); `detail` says what happened,
 * for the message only: gaps match on `check` and `kind`.
 */
export interface Failure {
  readonly check: string
  readonly kind: FailureKind
  readonly detail: string
}

export interface KnownGap {
  /** Why the fixture fails and what closes the gap (an issue or PR). */
  readonly reason: string
  /**
   * The failures the fixture has today: each check, with its kind. A check
   * that fails more than once (two assertions alike) is listed as many times.
   */
  readonly failures: ReadonlyArray<{ readonly check: string; readonly kind: FailureKind }>
  /**
   * The open xx.hocon PR that adds the fixture (`o3co/xx.hocon#170`). Remove
   * it once the PR merges: from then on an absent fixture fails the run. While
   * the fixture is present and this is still set, the runner warns.
   */
  readonly fixtureFrom?: string
}

const key = (f: { check: string; kind: FailureKind }): string => `${f.check}: ${f.kind}`

/**
 * Whether `failures` are what `gap` allows: `undefined` when they are,
 * otherwise the message to fail the test with. With no gap, any failure fails.
 */
export function gapVerdict(gap: KnownGap | undefined, failures: readonly Failure[]): string | undefined {
  const got = failures.map(f => `${key(f)} (${f.detail})`)
  if (gap === undefined) {
    return failures.length === 0 ? undefined : `failed checks:\n  ${got.join('\n  ')}`
  }
  if (failures.length === 0) {
    return `listed as a known gap but passes — remove the entry (${gap.reason})`
  }
  // Compared as multisets: each listed failure accounts for one failure.
  const want = new Map<string, number>()
  for (const f of gap.failures) want.set(key(f), (want.get(key(f)) ?? 0) + 1)
  const unlisted: string[] = []
  for (const f of failures) {
    const n = want.get(key(f)) ?? 0
    if (n > 0) want.set(key(f), n - 1)
    else unlisted.push(`${key(f)} (${f.detail})`)
  }
  const closed = [...want].flatMap(([k, n]) => Array<string>(n).fill(k))
  if (unlisted.length === 0 && closed.length === 0) return undefined
  const lines = [
    `known gap differs from its entry (${gap.reason})`,
    ...unlisted.map(l => `  not listed: ${l}`),
    ...closed.map(l => `  listed but no longer fails — remove it: ${l}`),
  ]
  return lines.join('\n')
}

/**
 * The fixtures to run, each with its gap if it has one; the gaps whose fixture
 * is absent from `names` and comes from an open PR (not yet published); and
 * the gaps whose fixture is absent for no such reason (a failure).
 */
export function planGapCases(
  names: readonly string[],
  gaps: ReadonlyMap<string, KnownGap>,
): {
  run: ReadonlyArray<{ readonly name: string; readonly gap: KnownGap | undefined }>
  unpublished: ReadonlyArray<{ readonly name: string; readonly gap: KnownGap }>
  missing: ReadonlyArray<{ readonly name: string; readonly gap: KnownGap }>
} {
  const present = new Set(names)
  const absent = [...gaps].filter(([name]) => !present.has(name)).map(([name, gap]) => ({ name, gap }))
  return {
    run: names.map(name => ({ name, gap: gaps.get(name) })),
    unpublished: absent.filter(({ gap }) => gap.fixtureFrom !== undefined),
    missing: absent.filter(({ gap }) => gap.fixtureFrom === undefined),
  }
}

/** The title of the skipped test that reports an unpublished gap. */
export function unpublishedTitle(name: string, gap: KnownGap): string {
  return `${name}: known gap, fixture not yet published (${gap.fixtureFrom}; ${gap.reason})`
}

/** Why a missing gap fails: its fixture is absent and no open PR adds it. */
export function missingMessage(name: string, gap: KnownGap): string {
  return `${name}: listed as a known gap but the fixture is absent, and the entry names no PR that adds it — fix or remove the entry (${gap.reason})`
}

/**
 * The warning for a stale marker: the gap's fixture is present (published)
 * but its entry still names the PR that adds it. `undefined` when the entry
 * names no PR.
 */
export function staleMarkerWarning(name: string, gap: KnownGap): string | undefined {
  if (gap.fixtureFrom === undefined) return undefined
  return `known gap ${name}: fixtureFrom ${gap.fixtureFrom} is set but the fixture is published; remove the marker`
}

/**
 * Warn, without failing, when a present fixture's gap still has `fixtureFrom`.
 * A runner calls this for each gap whose fixture it runs.
 */
export function warnIfStaleMarker(name: string, gap: KnownGap, warn: (message: string) => void = console.warn): void {
  const message = staleMarkerWarning(name, gap)
  if (message !== undefined) warn(message)
}
