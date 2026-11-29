# rv131-view-reentry-through-resolve-time-merge — expectation from the reference model, not from Lightbend

kind: e23-view-reentry
lightbend-1.4.10: ERR

E23 rule 0: `x.a`'s top assignment `${x.b}` looks back to `hello`; `${x.b}` reaches `x.a` again inside that view and resolves it afresh there, so `r = x.a = x.b = "hello"`. The object `x` is merged with `${base}` at resolve time, and a key held by one layer keeps its slot through that merge (resolution-model §2.1, §10.2), so the look-back is a document-slot view, as when `x`'s layers are merged at parse time. Lightbend's cycle markers ignore the view: cycle error at `${x.b}`.

See docs/resolution-model.md (§11, §12) and docs/fixture-conventions.md "Resolution-model fixtures".
