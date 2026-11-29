# rv140-limit-dense5 — expectation from the reference model, not from Lightbend

kind: o3co-limit
lightbend-1.4.10: none (still running after 5 minutes)

resolution-model §10.3 [o3co]: five keys each reading all five, written twice. The first cycle break arms the limits, and the region of the outermost substitution runs 424,733 lookups, over L = 100,000. The resolve fails with "resolution limit exceeded after a cycle break" (the expected file is a `.error`; conformance runners check only that the case errors, and implementations assert the limit error in their own tests).

Without the limits, the reference model resolves this document to `{}` in about 3 s of CPU; Lightbend 1.4.10 had not finished after 5 minutes, and six keys (dense6) take the model more than 2 minutes. §10.3 states this trade: such a deliberately tangled web of optional cycles is rejected.

See docs/resolution-model.md (§10.3, §11, §12) and docs/fixture-conventions.md "Resolution-model fixtures".
