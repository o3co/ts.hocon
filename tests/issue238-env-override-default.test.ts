/**
 * An override of an object's leaf from an unset environment variable keeps the
 * default, also when a sibling is overridden afterwards (ts.hocon#238, xx.hocon
 * rq39). Before, `db.port = ${?…}` after `db.host = ${?…}` dropped `db.host`.
 *
 * The fix is narrow. The last block pins what it leaves as it was, some of it
 * wrong; the resolution model of o3co/xx.hocon#67 replaces it.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, parseAsync, parseFile } from '../src/index.js'

const DEFAULTS = 'db { host = localhost, port = 5432 }\n'
const URL = 'url = "jdbc://"${db.host}":"${db.port}\n'
const KEPT = { db: { host: 'localhost', port: 5432 }, url: 'jdbc://localhost:5432' }
const read = (src: string, env: Record<string, string> = {}) => parse(src, { env }).toObject()

describe('unset environment overrides keep the defaults', () => {
  it.each([
    ['dotted overrides', DEFAULTS + 'db.host = ${?H}\ndb.port = ${?P}\n' + URL],
    ['dotted defaults too', 'db.host = localhost\ndb.port = 5432\ndb.host = ${?H}\ndb.port = ${?P}\n' + URL],
    ['object overrides', DEFAULTS + 'db { host = ${?H} }\ndb { port = ${?P} }\n' + URL],
    ['one object with both', DEFAULTS + 'db { host = ${?H}, port = ${?P} }\n' + URL],
  ])('%s', async (_, src) => {
    expect(read(src)).toEqual(KEPT)
    expect((await parseAsync(src, { env: {} })).toObject()).toEqual(KEPT)
  })

  it('a deeper object', () => {
    expect(read('s.db { host = a, port = 1, user = u }\ns.db.host = ${?H}\ns.db.port = ${?P}\ns.db.user = ${?U}\n')).toEqual({
      s: { db: { host: 'a', port: 1, user: 'u' } },
    })
  })

  it('a variable that is set wins', () => {
    expect(read(DEFAULTS + 'db.host = ${?H}\ndb.port = ${?P}\n' + URL, { H: 'example.org' })).toEqual({
      db: { host: 'example.org', port: 5432 },
      url: 'jdbc://example.org:5432',
    })
  })

  it('an earlier value in the overriding object is the fallback, not the outer default', () => {
    expect(read(DEFAULTS + 'db { host = b, host = ${?H} }\n')).toEqual({ db: { host: 'b', port: 5432 } })
  })

  it('other literal defaults', () => {
    const src = 'db { t = 10 s, l = [1, 2], z = null, n = 1 }\ndb.t = ${?T}\ndb.l = ${?L}\ndb.z = ${?Z}\ndb.n = ${?N}\n'
    expect(read(src)).toEqual({ db: { t: '10 s', l: [1, 2], z: null, n: 1 } })
  })

  it('the nearer of two defaults stays', () => {
    expect(read('a.b.x = 1\na { b.x = 2, b.x = ${?X} }\n')).toEqual({ a: { b: { x: 2 } } })
  })

  it('an override that names a key of the document does not hide its value', () => {
    expect(read('b = 2\nb = ${?a.x}\nx = 2\nx = ${?M}\na.x = 1\na.x = ${?x}\n')).toEqual({ a: { x: 2 }, b: 2, x: 2 })
  })

  it('a required override does not fall back', () => {
    expect(() => read(DEFAULTS + 'db.host = ${H}\ndb.port = ${?P}\n')).toThrow('${H}')
  })
})

describe('left as before', () => {
  it.each([
    ['a second override of the same leaf', DEFAULTS + 'db.host = ${?A}\ndb.host = ${?B}\ndb.port = ${?P}\n', { db: { port: 5432 } }],
    ['a path that starts at a root key', 'env.h = 1\n' + DEFAULTS + 'db.host = ${?env.h2}\ndb.port = ${?P}\n', { env: { h: 1 }, db: { port: 5432 } }],
    ["a path into the leaf's own object", DEFAULTS + 'db.host = ${?db.none}\ndb.port = ${?P}\n', { db: { port: 5432 } }],
  ])('%s', (_, src, want) => {
    expect(read(src)).toEqual(want)
  })

  it('the kept default is not what a reference elsewhere looks back to', () => {
    expect(read('x = [1]\ndb { x = 1, copy = ${x} }\ndb.x = ${?M}\nx += 2\n')).toEqual({
      x: [1, 2],
      db: { x: 1, copy: [1, 2] },
    })
    expect(read('o { o = 1 }\no { o = ${?M}, history = ${o} }\n')).toEqual({ o: { o: 1, history: { o: 1 } } })
  })

  it('an included default (Lightbend drops it)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-238-'))
    writeFileSync(join(dir, 'inner.conf'), 'db { x = 1, y = 2 }\n')
    writeFileSync(join(dir, 'main.conf'), 'include "inner.conf"\ndb.x = ${?X}\ndb.y = ${?Y}\n')
    expect(parseFile(join(dir, 'main.conf'), { env: {} }).toObject()).toEqual({ db: { y: 2 } })
  })
})
