/**
 * ts.hocon#250 — the caps at their limits, and the input that used to end in
 * a fatal heap out-of-memory. Each case runs in a child process with a raised
 * heap (and, for the former crash, a raised stack), on the built package
 * (`pnpm build` first). They take seconds and about 1-1.5 GB each, so they run
 * only with HOCON_HEAVY_TESTS=1, in their own CI job.
 */
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const child = fileURLToPath(new URL('./_helpers/issue250-child.mjs', import.meta.url))
const dist = fileURLToPath(new URL('../dist/index.js', import.meta.url))

type Outcome = { outcome: string; message?: string }

function run(shape: string, n: number, opts: { stack?: boolean; stackKB?: number; toObject?: boolean; heapMB?: number } = {}): Outcome {
  const stack = opts.stackKB !== undefined ? [`--stack-size=${opts.stackKB}`] : opts.stack ? ['--stack-size=7000'] : []
  const flags = [`--max-old-space-size=${opts.heapMB ?? 6144}`, ...stack]
  const out = execFileSync(process.execPath, [...flags, child, dist, shape, String(n), opts.toObject ? 'toObject' : ''], {
    encoding: 'utf8',
    timeout: 300_000,
  })
  return JSON.parse(out.trim()) as Outcome
}

const outputCap = 'resolved value too large: more than 5000000 objects and lists'
const workingSet = 'resolver working set too large: more than 8000000 cached paths'

describe.runIf(process.env.HOCON_HEAVY_TESTS === '1')('ts.hocon#250 at the limits (heavy)', { timeout: 600_000 }, () => {
  it('w_i: loads at 2,234 (4,997,460 objects), fails at 2,235', () => {
    expect(run('w', 2234)).toEqual({ outcome: 'loads' })
    expect(run('w', 2235)).toEqual({ outcome: 'ResolveError', message: outputCap })
  })

  it('c_i: the output cap stops it first, loads at 3,160, fails at 3,161', () => {
    expect(run('c', 3160)).toEqual({ outcome: 'loads' })
    expect(run('c', 3161)).toEqual({ outcome: 'ResolveError', message: outputCap })
  })

  it('the cache: loads at 7,991 copies of a 1,000-key object, fails at 7,992', () => {
    expect(run('tpl', 7991)).toEqual({ outcome: 'loads' })
    expect(run('tpl', 7992)).toEqual({ outcome: 'ResolveError', message: workingSet })
  })

  it('c_i at 3,000 converts with toObject (a fatal out-of-memory before)', () => {
    expect(run('c', 3000, { toObject: true })).toEqual({ outcome: 'loads' })
  })

  it('c_i at 4,500 with a raised stack ends in a ResolveError, not out of memory', () => {
    expect(run('c', 4500, { stack: true })).toEqual({ outcome: 'ResolveError', message: workingSet })
  })

  it('caching and converting a value walk it without recursion: a 900-link chain loads on a small stack', () => {
    // 1.14.4: the chain loads at 180 KB but toObject() throws a RangeError;
    // at 90 KB the parse already fails.
    expect(run('obj', 900, { stackKB: 180 })).toEqual({ outcome: 'loads' })
    expect(run('obj', 900, { stackKB: 180, toObject: true })).toEqual({ outcome: 'loads' })
    expect(run('obj', 900, { stackKB: 90, toObject: true })).toEqual({ outcome: 'loads' })
  })

  it('the limits fire within a 2 GB heap, as the README says', () => {
    expect(run('c', 4500, { heapMB: 2048 })).toEqual({ outcome: 'ResolveError', message: workingSet })
    // The tightest value under the output limit (4,997,460 objects).
    expect(run('w', 2234, { heapMB: 2048 })).toEqual({ outcome: 'loads' })
  })
})
