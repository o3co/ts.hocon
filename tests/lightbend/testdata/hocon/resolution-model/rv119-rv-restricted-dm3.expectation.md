# rv119-rv-restricted-dm3 — expectation from the reference model, not from Lightbend

kind: o3co-J1
lightbend-1.4.10: ERR

rv-restricted-dm one level deeper, where §11 J1 still decides "found": the key `k`'s collected stack, `{j: ${c}}`, holds only objects, so Lightbend's peek (which gives up here, and on rv117 / rv118, where the model now follows it) is not applied. Lightbend errors.

See docs/resolution-model.md (§11, §12) and docs/fixture-conventions.md "resolution-model/".
