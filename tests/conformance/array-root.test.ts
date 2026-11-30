// tests/conformance/array-root.test.ts
//
// S3.5 conformance — xx.hocon fixture loop for array-root variants
// (ar01-ar03). Each fixture ships a Lightbend-generated .error sidecar
// (ConfigException$WrongType "has type LIST rather than object at file root");
// per the .error-sidecar convention the conformance assertion is "an error is
// raised" — the class pin (type error, not syntax error) lives in
// tests/spec-s3-5-array-root.test.ts.
//
// ar03-inner.conf is a sibling include-target, not a standalone fixture
// (see xx.hocon fixture-conventions §Sibling include-target files).
//
// Fixtures from: tests/lightbend/testdata/hocon/array-root/ (fetched by
// `make testdata`; the suite fails when the group is missing or empty).

import { describe } from 'vitest'
import { parseFile } from '../../src/index.js'
import { listFixtures, runFixtureGroup, sidecarFailures } from '../_helpers/fixture-group.js'
import { categoryOf } from '../_helpers/error-category.js'

describe('S3.5 conformance — array-root fixtures must error', () => {
  // Every fixture in testdata/hocon/array-root/ (tests/_helpers/fixture-group.ts):
  // its .error sidecar means the array-at-file-root document errors, with a
  // type error (not a syntax error). `*-inner.conf` files are include targets.
  runFixtureGroup({
    group: 'array-root',
    minFixtures: 3,
    fixtures: listFixtures('array-root', { skipFile: file => file.endsWith('-inner.conf') }),
    check: f =>
      sidecarFailures(
        f,
        () => parseFile(f.path).toObject(),
        // the sidecar's category, from the array-root error itself
        e => (e instanceof Error && /array (at|rather than object at) file root/i.test(e.message) ? categoryOf(e) : undefined),
      ),
    title: f => `${f.file} — array-at-file-root document errors (type error, not syntax)`,
  })
})
