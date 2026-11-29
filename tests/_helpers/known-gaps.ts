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
// A gap may name a fixture the corpus does not have yet (an open xx.hocon PR).
// Such a gap is "not yet published": it is neither a pass nor a fail. The
// runner reports it as a skipped test, and the gap becomes an ordinary typed
// gap as soon as `make testdata` fetches the fixture.

/**
 * How a check failed:
 * - `threw`: a value was expected and the reader raised an error;
 * - `wrong-value`: the reader gave a value other than the expected one;
 * - `no-error`: an error was expected and the reader gave a value;
 * - `wrong-error`: an error was expected and the reader raised another kind.
 */
export type FailureKind = 'threw' | 'wrong-value' | 'no-error' | 'wrong-error'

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
  /** The failures the fixture has today: each check, with its kind. */
  readonly failures: ReadonlyArray<{ readonly check: string; readonly kind: FailureKind }>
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
  const want = new Set(gap.failures.map(key))
  const have = new Set(failures.map(key))
  const unlisted = failures.filter(f => !want.has(key(f))).map(f => `${key(f)} (${f.detail})`)
  const closed = [...want].filter(k => !have.has(k))
  if (unlisted.length === 0 && closed.length === 0) return undefined
  const lines = [
    `known gap differs from its entry (${gap.reason})`,
    ...unlisted.map(l => `  not listed: ${l}`),
    ...closed.map(l => `  listed but no longer fails — remove it: ${l}`),
  ]
  return lines.join('\n')
}

/**
 * The fixtures to run, each with its gap if it has one, and the gaps whose
 * fixture is absent from `names` (not yet published).
 */
export function planGapCases(
  names: readonly string[],
  gaps: ReadonlyMap<string, KnownGap>,
): {
  run: ReadonlyArray<{ readonly name: string; readonly gap: KnownGap | undefined }>
  unpublished: ReadonlyArray<{ readonly name: string; readonly gap: KnownGap }>
} {
  const present = new Set(names)
  return {
    run: names.map(name => ({ name, gap: gaps.get(name) })),
    unpublished: [...gaps].filter(([name]) => !present.has(name)).map(([name, gap]) => ({ name, gap })),
  }
}

/** The title of the skipped test that reports an unpublished gap. */
export function unpublishedTitle(name: string, gap: KnownGap): string {
  return `${name}: known gap, fixture not yet published (${gap.reason})`
}
