# rv147-limit-budget-61-values-edge-cases — expectation from the reference model, not from Lightbend

kind: o3co-limit
lightbend-1.4.10: {"e1":[],"e10":[1,2],"e2":{},"e3":[1],"e4":{"a":{"b":1,"c":2}},"e5":" ","e6":2,"e7":"x  y","e8":{"a":1},"e9":"foo bar","pad":[1,1],"r":[{}],"s":{},"t":[{}]}

resolution-model §10.3 [o3co], the value count V with its edge cases. rv146 (62 values, loads) and rv147 (61 values, fails) pin it together, as rv141 / rv142 do for a plain document.

- The cycle core is rv141's (`r = ${?t}`, `t = [${?r}, ${s}]`, `s` = `{}` over fourteen look-back doublings), with a 150-byte string. It builds **614,415** weight units inside the region of the `r` / `t` break.
- V (§10.3): the root 1; `r` 1; `t` 3; `s` 30 (the string, 14 × 2 substitutions, `{}`); and the edge cases:
  - `e1 = []` 1; `e2 = {}` 1;
  - `e3 += 1` 3 (`Concat(${?e3}, [1])`: the substitution, the list, the number);
  - `e4.a.b = 1` / `e4.a.c = 2` 4 (F5 merges the two dotted objects: `e4`, `a`, two numbers);
  - `e5 = ${?nope} ${?nope}` 3 (two substitutions and the whitespace §1.4 keeps between them);
  - `e6 = 1` / `e6 = 2` 1 (F2 drops the first);
  - `e7 = "x" ${?nope} "y"` 3 (§1.4 joins `"x"` with the space after it, and the space before `"y"` with it);
  - `e8 = 1` / `e8 = { a = 1 }` 2 (F6 drops the number);
  - `e9 = foo bar` 1 (one unquoted string);
  - the included file: `e10 = [1, 2]` 3 and `e11 = ${?nope}` 1;
  - `pad` 1 + its items.
- rv146: 59 + 3 = **62** values, B = 620,000 ≥ 614,415: loads. rv147: 59 + 2 = **61** values, B = 610,000 < 614,415: fails with "resolution limit exceeded after a cycle break". The weight is 5,585 below rv146's budget and 4,415 above rv147's.
- Lightbend 1.4.10 has no limit and gives the value above for rv147.

See docs/resolution-model.md (§10.3, §12) and docs/fixture-conventions.md "Resolution-model fixtures".
