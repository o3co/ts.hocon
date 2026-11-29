# rv155-j8-created-reentry-optional — expectation from the reference model, not from Lightbend

kind: o3co-J8
lightbend-1.4.10: {"d":{"k":[1]},"p":[1]}

resolution-model §11 J8 [o3co]: rv154 with optional self-references (`d = ${?d}`, written around `d.k = ${?zz}`).

The created `${?d.k}` re-enters its own marker as in rv154. Here it is optional, so the break gives MISSING, and `p` is left out: `{"d": {"k": [1]}}`.

Lightbend 1.4.10 gives `p = [1]`. The released py v1.14.3 gives `{"d": {}}`. #149 tracks parity.

See docs/resolution-model.md (§11 J8, §12) and docs/fixture-conventions.md "Resolution-model fixtures".
