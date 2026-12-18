// Copyright 2026 1o1 Co. Ltd.
// SPDX-License-Identifier: Apache-2.0
//
// ts.hocon's errors in the vocabulary of xx.hocon's fixtures: the error
// categories of resolution-model §0, as an `.error` sidecar's `Category` line,
// a legacy `-expected-error.json`'s `category`, a deferred-resolution
// scenario's `errorCategory` and a model-corpora record's `category` name them.
// This is the one place ts.hocon's errors are mapped onto them. The fixture
// runners (through tests/_helpers/error-category.ts) and the differential
// adapter tools/hocon-json.mjs use it, and compare the category exactly.
//
// Plain ESM, like the adapter, so it runs on the Node floor without type
// stripping. The error classes are passed in, so the tests (src) and the
// adapter (the built bundle) each give their own module's classes.
//
// ts.hocon raises an undefined substitution, a cycle, a concatenation of
// mismatched kinds (Lightbend's WrongType) and some load-time failures all as a
// ResolveError. They are told apart by the start of the message. When the
// parse was given an origin description, the message starts with
// `<origin>: ` (deferred-resolution dr12). The caller passes the origins it
// gave, and only those are taken off: an origin can contain `: ` or read like a
// category, so the message alone cannot say where the origin ends. A top-level
// file that cannot be read is a load-time failure. An error that matches no
// category gives undefined, which equals no expected category.

/** The §0 categories, as the sidecars and scenarios spell them. */
export const CATEGORIES = Object.freeze([
  'CycleError',
  'ResolveError',
  'TypeError',
  'NotResolved',
  'ResolutionLimit',
  'ParseError',
])

// ResolveErrors raised while loading (includes): §0's parse-error category
// covers load-time failures, a missing required include among them.
const LOAD_TIME = [
  'circular include: ',
  'include depth limit exceeded',
  'required include file not found: ',
  'include package(', // a package that cannot be looked up (Yarn PnP), as a PackageLookupError
]

/** @param {string} msg */
function resolveCategory(msg) {
  if (msg.startsWith('circular substitution: ${')) return 'CycleError'
  if (msg.startsWith('could not resolve substitution: ${')) return 'ResolveError'
  if (msg.startsWith('cannot concatenate ') || msg.startsWith('included file has array at file root')) return 'TypeError'
  if (LOAD_TIME.some(p => msg.startsWith(p))) return 'ParseError'
  return undefined
}

// The array-root document error (S3.5): `<origin>: <line>:<col>: document has
// type array ...`, the origin being `input` when the parse was given none.
const ARRAY_ROOT = /^\d+:\d+: document has type array rather than object at file root /

/**
 * `msg` without the longest of `origins` that leads it as `<origin>: `, or
 * `msg` itself when none does.
 *
 * @param {string} msg
 * @param {readonly string[]} origins
 */
function withoutOrigin(msg, origins) {
  let best = ''
  for (const o of origins) {
    if (o.length > best.length && msg.startsWith(`${o}: `)) best = o
  }
  return best === '' ? msg : msg.slice(best.length + 2)
}

/**
 * The §0 category of an error a parse, a resolve or a getter raises.
 *
 * @param {unknown} e
 * @param {{ ParseError: Function, ResolveError: Function, ResolutionLimitError: Function,
 *           PackageLookupError: Function, ConfigError: Function, NotResolvedError: Function }} lib
 *   ts.hocon's error classes
 * @param {readonly string[]} [origins] the origin descriptions the parses
 *   behind `e` were given
 * @returns {string | undefined}
 */
export function errorCategory(e, lib, origins = []) {
  const msg = e instanceof Error ? e.message : ''
  const detail = withoutOrigin(msg, origins)
  // an internal error (ts.hocon's own invariant) is none, whatever its class
  if (detail.startsWith('internal:')) return undefined
  if (e instanceof lib.ResolutionLimitError) return 'ResolutionLimit'
  if (e instanceof lib.ParseError) return 'ParseError'
  if (e instanceof lib.NotResolvedError) return 'NotResolved'
  if (e instanceof lib.PackageLookupError) return 'ParseError'
  if (e instanceof lib.ResolveError) return resolveCategory(detail)
  // Node's error for a file it cannot read (ENOENT, EACCES, EISDIR): the
  // top-level file, a load-time failure (Lightbend's IO)
  if (e instanceof Error && typeof (/** @type {{ syscall?: unknown }} */ (e)).syscall === 'string') return 'ParseError'
  if (e instanceof lib.ConfigError) {
    // An array-root document (S3.5), which has no path, or a getter's value of
    // another type: Lightbend's WrongType. A missing path (Lightbend's Missing)
    // is none, and so is a null value (Lightbend's Null, a Missing).
    const path = /** @type {{ path?: unknown }} */ (e).path
    if (path === '' && ARRAY_ROOT.test(withoutOrigin(msg, [...origins, 'input']))) return 'TypeError'
    if (detail.startsWith('expected ') && !detail.endsWith(', got null')) return 'TypeError'
  }
  return undefined
}
