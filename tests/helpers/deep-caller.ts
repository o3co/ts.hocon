// A call that has used most of the stack before running `fn`, for the tests
// that hold an outcome independent of the caller's stack.
//
// `go` recurses once per frame. Its capacity is measured with `go` itself
// (frame sizes differ by engine, platform and coverage instrumentation), just
// before each use, so the JIT tier `go` runs in is the one it was measured in.
// If `go` still runs out before `fn` starts (a tier change in between), the
// descent is retried a little shallower: only a RangeError from inside `fn`
// is the outcome under test.

const go = <T,>(n: number, fn: () => T): T => (n === 0 ? fn() : go(n - 1, fn))

function capacity(): number {
  let lo = 0
  let hi = 1 << 20
  while (hi - lo > 64) {
    const mid = (lo + hi) >> 1
    try {
      go(mid, () => 0)
      lo = mid
    } catch {
      hi = mid // the engine's stack ran out
    }
  }
  return lo
}

/** `fn()`, called with about `used` (default 80%) of the stack already used. */
export function nearlyFull<T>(fn: () => T, used = 0.8): T {
  for (let attempt = 0; ; attempt++) {
    capacity() // settle go's tier
    const frames = Math.floor(capacity() * used * (1 - 0.05 * attempt))
    let entered = false
    try {
      return go(frames, () => {
        entered = true
        return fn()
      })
    } catch (e) {
      if (entered || attempt >= 4 || !(e instanceof RangeError)) throw e
    }
  }
}
