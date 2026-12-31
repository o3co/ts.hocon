// The toml adapter reads smol-toml's dates as `Date`. The peer range has no
// upper bound, so it asks for them instead of relying on the library's default
// (#222): here smol-toml's default is the other one.
import { expect, it, vi } from 'vitest'
import type { parse } from 'smol-toml'
import { parseTomlConfig } from '../../src/adapters/toml.js'

vi.mock('smol-toml', async importOriginal => {
  const actual = await importOriginal<typeof import('smol-toml')>()
  return {
    ...actual,
    parse: (toml: string, opts?: Parameters<typeof parse>[1]) =>
      actual.parse(toml, { ...opts, useLegacyDate: opts?.useLegacyDate ?? false }),
  }
})

it('reads dates the same when smol-toml defaults to useLegacyDate: false', () => {
  expect(parseTomlConfig('a = 1979-05-27T07:32:00Z\nb = 1979-05-27\nc = 07:32:00').toObject())
    .toEqual({ a: '1979-05-27T07:32:00Z', b: '1979-05-27', c: '07:32:00' })
})
