// tests/conformance/empty-file.test.ts
//
// S3.1 conformance — xx.hocon fixture loop for empty-file variants.
// Each of ef01-ef06 is an empty/whitespace/comment-only document.
// Per spec HOCON.md §Omit root braces (L134-136), a file that does not begin
// with `[` or `{` is parsed as if enclosed in `{}` — an empty document
// therefore parses to the empty object. (L130-132 is the JSON baseline, not
// HOCON-normative; the former reject-posture was revoked — see xx.hocon E10.)
//
// The `{}` -expected.json sidecars in xx.hocon are normative as-is; no
// per-impl override applies.
//
// Fixtures from: tests/lightbend/testdata/hocon/empty-file/ef01-ef06.conf
// (copied from xx.hocon via local fixture sync)

import { describe, expect, it } from 'vitest'
import { listFixtures, runFixtureGroup, sidecarFailures } from '../_helpers/fixture-group.js'
import { parse } from '../../src/index.js'

describe('S3.1 conformance — empty-file fixtures parse to {}', () => {
  // Every fixture in testdata/hocon/empty-file/ (tests/_helpers/fixture-group.ts):
  // an empty / whitespace / comment / BOM-only document parses to its
  // -expected.json, {}.
  runFixtureGroup({
    group: 'empty-file',
    fixtures: listFixtures('empty-file'),
    check: f => sidecarFailures(f, () => parse(f.text()).toObject(), () => true),
    title: f => `${f.file} — empty/whitespace/comment-only document parses to {}`,
  })
})
