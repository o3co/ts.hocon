# rv142-limit-budget-40-values — expectation from the reference model, not from Lightbend

kind: o3co-limit
lightbend-1.4.10: {"pad":[1,1,1,1],"r":[{}],"s":{},"t":[{}]}

resolution-model §10.3 [o3co], the weight budget B = 10,000 × V, where V is the number of document values. rv141 and rv142 pin V together.

- The document is rv141 with one pad item fewer. V counts (§10.3): the root object 1; `r = ${?t}` 1; `t = [${?r}, ${s}]` 3 (the list and two substitutions); `s`: the string 1, the 14 lines `s = ${s}${s}` 28 (a concatenation counts only its pieces), `s = {}` 1; `pad` 1 + its items. rv141: 36 + 5 = **41** values, B = 410,000. rv142: 36 + 4 = **40** values, B = 400,000.
- `r` starts the outermost substitution `${?t}`; `t`'s `${?r}` meets it again (a cycle break, which arms). Inside that region, `${s}` resolves `s`: `{}` on top of fourteen look-back doublings of a 99-byte string (E16: the entries below an unflagged object are evaluated; F6 then drops the string). The joins and the lookup results built there weigh **405,531** units.
- So rv141 loads (405,531 ≤ 410,000) and rv142 fails with "resolution limit exceeded after a cycle break" (405,531 > 400,000). An implementation that counts V one too high loads rv142; one too low fails rv141. The weight is 4,469 below rv141's budget and 5,531 above rv142's, so small differences in counting the weight do not flip either case.
- Lightbend 1.4.10 has no limit and gives the value above for rv142.

See docs/resolution-model.md (§10.3, §12) and docs/fixture-conventions.md "Resolution-model fixtures".
