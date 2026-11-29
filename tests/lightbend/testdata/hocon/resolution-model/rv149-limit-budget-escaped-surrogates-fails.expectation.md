# rv149-limit-budget-escaped-surrogates-fails — expectation from the reference model, not from Lightbend

kind: o3co-limit
lightbend-1.4.10: {"pad":[1,1,1,1,1,1,1,1,1,1,1],"r":[{}],"s":{},"t":[{}]}

resolution-model §10.3 [o3co]: text is weighed after escape decoding. rv148 (loads) and rv149 (fails) pin it together.

- The document is rv141's cycle core with `s`'s string written as 29 escaped surrogate pairs, `😀`. Decoded, each pair is one character (U+1F600) of 4 UTF-8 bytes, so the string weighs 1 + ⌊116 / 16⌋ = 8. The region builds **475,163** weight units.
- V is 36 + the pad items: rv148 has 36 + 12 = **48** values (B = 480,000), so it loads. rv149 has 36 + 11 = **47** values (B = 470,000), so it fails with "resolution limit exceeded after a cycle break". The weight is 4,837 below rv148's budget and 5,163 above rv149's.
- An implementation that weighs the escapes as written (12 bytes a pair), or each surrogate as a lone one (3 + 3 bytes), builds more and fails rv148. One that counts UTF-16 code units or code points builds less and loads rv149.
- A lone `\uXXXX` surrogate counts 3 bytes (as U+FFFD). It is not pinned by a fixture, because writing a lone surrogate into JSON output is not portable.
- Lightbend 1.4.10 has no limit and gives the value above for rv149.

See docs/resolution-model.md (§10.3, §12) and docs/fixture-conventions.md "Resolution-model fixtures".
