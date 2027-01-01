# HOCON Spec Compliance — ts.hocon

This file extends the canonical item definitions in [`xx.hocon/docs/spec-checklist.md`](https://github.com/o3co/xx.hocon/blob/main/docs/spec-checklist.md). It inherits all 210 items in the same order, adding `tests:` and `status:` fields for this implementation.

- **`tests:`** — path to the test or fixture exercising each item, or `—` when no test covers it (test debt).
- **`status:`** — uses the glyphs defined in the template legend (✅ ⚠️ ❌ 🤷 ➖). Default is 🤷 (no test, unverified).
- **Compliance rate** — computed as `(✅ + ⚠️·0.5) / total` (spec-total) and `(✅ + ⚠️·0.5) / (total − ➖)` (in-scope). See the [template](https://github.com/o3co/xx.hocon/blob/main/docs/spec-checklist.md) for the full convention and the [cross-impl matrix](https://github.com/o3co/xx.hocon/blob/main/docs/compliance-matrix.md) for the current ts.hocon rollup. The matrix is the source of truth for current counts; intra-file rollups would drift.
- **Out-of-scope items** — inherited verbatim from the template; `status: ➖`.
- **Pre-population source** — GitHub issues on [o3co/ts.hocon](https://github.com/o3co/ts.hocon) verified at time of writing; see individual items for links.

Section headings (S1–S26) match the template exactly for cross-impl matrix alignment.

---

## S1. Unchanged from JSON

- **S1.1** Files must be valid UTF-8 — §Unchanged from JSON (L117)
  out-of-scope: The public `parse()` API accepts a JS `string`, which is already a decoded
  Unicode sequence — Node.js (and browsers) perform UTF-8 decoding at the I/O boundary before
  the string reaches the parser. `parseFile()` uses `fs.readFileSync(path, 'utf-8')`. Note
  that Node's default UTF-8 decoder is **non-fatal**: invalid byte sequences are silently
  replaced with U+FFFD (REPLACEMENT CHARACTER), not thrown. Strict rejection of invalid
  UTF-8 would require a custom decoder (e.g. `TextDecoder` with `{fatal: true}`) at the I/O
  layer. The HOCON parser itself cannot observe raw byte sequences and has no mechanism to
  detect or reject invalid UTF-8 — what reaches the parser layer is always a valid JS string.
  S1.1 is therefore structurally inapplicable to the parser layer in JS runtimes; honoring
  it is the caller's responsibility (provide bytes pre-validated, or wrap I/O with a strict
  decoder). xx.hocon conformance fixtures cannot test this case via the public API.
  tests: tests/config.test.ts (S1.1 describe block — sanity checks multi-byte chars accepted)
  status: ➖
- **S1.2.1** Quoted strings accept valid JSON escape sequences (`\" \\ \/ \b \f \n \r \t`) — §Unchanged from JSON (L118)
  tests: tests/lexer.test.ts:49; tests/lightbend/testdata/subst-tokenize/st10-escape-newline.conf (fixture)
  status: ✅
- **S1.2.2** Unknown / invalid escape sequence (e.g. `\q`, `\x`) is rejected — §Unchanged from JSON (L118)
  tests: tests/lexer.test.ts:86; tests/lightbend/testdata/subst-tokenize/st-err01-invalid-escape-x.conf (fixture)
  status: ✅
- **S1.2.3** Malformed `\uXXXX` (short / non-hex) is rejected — §Unchanged from JSON (L118)
  tests: tests/lexer.test.ts:74; tests/lightbend/testdata/subst-tokenize/st-err03-invalid-unicode-short.conf (fixture)
  status: ✅
- **S1.2.4** Unescaped control char / raw newline in quoted string is rejected — §Unchanged from JSON (L118)
  tests: tests/lightbend/testdata/subst-tokenize/st-err07-newline-in-string.conf (fixture); tests/lightbend/testdata/hocon/quoted-control/qc01–qc12 (fixtures, xx.hocon#130); tests/issue130-quoted-control.test.ts (full C0 sweep + key / path / array / substitution / include / concatenation / `+=` / every include form, error position, legal forms outside double quotes); tests/render-hocon.test.ts ("renderHocon escapes control characters")
  status: ✅
- **S1.2.5** Unterminated quoted string is rejected — §Unchanged from JSON (L118)
  tests: tests/lexer.test.ts:175; tests/lightbend/testdata/subst-tokenize/st-err06-unterminated-string.conf (fixture)
  status: ✅
- **S1.2.6** Unpaired UTF-16 surrogate codepoint in `\uXXXX` escape — §Unchanged from JSON (L118)
  out-of-scope: intentional language-natural divergence. Java (Lightbend reference) silently accepts unpaired surrogates because Java strings are 16-bit code-unit sequences; Rust `char` and Go `rune` cannot represent them and reject. xx.hocon conformance fixtures cannot cover this case (the Java generator fails to encode unpaired surrogates as UTF-8 when writing expected JSON). Each implementation follows its language's string-type constraints. Documented in xx.hocon commit 86bd82e.
  tests: tests/lexer.test.ts:67
  status: ➖
- **S1.3** Value types: string, number, object, array, boolean, null — §Unchanged from JSON (L119)
  tests: tests/parser.test.ts:66
  status: ✅
- **S1.4** Number formats match JSON (no NaN, no Infinity) — §Unchanged from JSON (L120)
  tests: tests/config.test.ts:64; tests/coerce.test.ts:50
  status: ✅

## S2. Comments

- **S2.1** `//` line comment — §Comments (L125)
  tests: tests/lexer.test.ts:29
  status: ✅
- **S2.2** `#` line comment — §Comments (L125)
  tests: tests/lexer.test.ts:36; tests/lightbend/testdata/equiv01/comments.conf (fixture)
  status: ✅
- **S2.3** Comment markers inside quoted strings are literal — §Comments (L126)
  tests: tests/lexer.test.ts:273
  status: ✅

## S3. Omit root braces

- **S3.1** Empty document (empty / whitespace-only / comment-only / BOM-only file) parses to the empty object `{}` — §Omit root braces (L130-136)
  tests: tests/spec-s3-1-empty-file.test.ts; tests/spec-s3-1-empty-include.test.ts; tests/conformance/empty-file.test.ts; tests/config.test.ts (S3.1 describe block)
  status: ✅
  notes: Corrected 2026-07-23 (xx.hocon E10). The item previously read "Empty file is
  invalid" — a misreading of the L130-132 JSON baseline as HOCON-normative; the L134
  brace-omission relaxation makes an empty document the empty object. The Phase 6 #3h
  `assertNonEmptyDocument` guard (a regression vs. pre-1.3.0 releases) is removed from
  `buildResolveContext()` and the include-loader package paths; empty documents parse
  to `{}` uniformly at top level and on every include path.
- **S3.2** Root non-object/non-array is invalid (when explicitly enclosed) — §Omit root braces (L131)
  tests: tests/parser.test.ts:355
  status: ✅
- **S3.3** Implicit `{}` when file does not start with `[` or `{` — §Omit root braces (L134)
  tests: tests/lightbend/testdata/equiv01/no-root-braces.conf (fixture)
  status: ✅
- **S3.4** Unbalanced trailing `}` without opening `{` is invalid — §Omit root braces (L138)
  tests: tests/parser.test.ts (S3.4 test group)
  status: ✅ — Fixed 2026-08-17 ([#55](https://github.com/o3co/ts.hocon/issues/55)): the
  unbraced-root parse path now verifies all tokens were consumed, so a stray `}` (or any
  other trailing token) after unbraced root content is a ParseError. The braced-root and
  array-root paths already validated this.
- **S3.5** Array-root document is valid syntax; object-rooted parse API rejects with a type error — §Include semantics: merging (L989-991)
  tests: tests/spec-s3-5-array-root.test.ts; tests/conformance/array-root.test.ts (ar01–ar03 `.error` sidecars)
  status: ✅ — Added 2026-07-23. `Parser.parse()` accepts `[` at root and parses the array
  value (malformed arrays / trailing content stay `ParseError`); `buildResolveContext()`
  rejects an array-root AST with `ConfigError` ("document has type array rather than
  object at file root"), matching Lightbend's `Parseable.forceParsedToObject`
  (`WrongType`). Previously rejected with `ParseError` "expected key, got lbracket" —
  right net outcome, wrong kind at the wrong layer.

## S4. Key-value separator

- **S4.1** `=` is interchangeable with `:` — §Key-value separator (L143)
  tests: tests/lexer.test.ts:18; tests/lightbend/testdata/equiv01/equals.conf (fixture)
  status: ✅
- **S4.2** `:` / `=` may be omitted before `{` — §Key-value separator (L146)
  tests: tests/lightbend/testdata/equiv01/omit-colons.conf (fixture)
  status: ✅

## S5. Commas

- **S5.1** Newline acts as element/field separator — §Commas (L152)
  tests: tests/lightbend/testdata/equiv01/no-commas.conf (fixture)
  status: ✅
- **S5.2** Single trailing comma is allowed and ignored — §Commas (L155)
  tests: tests/parser.test.ts:304; tests/parser.test.ts:312
  status: ✅
- **S5.3** Two trailing commas (`[1,2,3,,]`) is invalid — §Commas (L160)
  tests: tests/parser.test.ts:319; tests/parser.test.ts:323
  status: ✅
- **S5.4** Leading comma (`[,1,2,3]`) is invalid — §Commas (L161)
  tests: tests/parser.test.ts:328; tests/parser.test.ts:332
  status: ✅
- **S5.5** Two consecutive commas (`[1,,2,3]`) is invalid — §Commas (L162)
  tests: tests/parser.test.ts:337
  status: ✅
- **S5.6** Same comma rules apply to object fields — §Commas (L163)
  tests: tests/parser.test.ts:342
  status: ✅

## S6. Whitespace

- **S6.1** Unicode Zs/Zl/Zp category characters are whitespace — §Whitespace (L170)
  tests: tests/lexer.test.ts:336; tests/lexer.test.ts:343
  status: ✅ (fixed by PR fix/s6-whitespace-expansion, issue #72 resolved)
- **S6.2** Non-breaking spaces (0x00A0, 0x2007, 0x202F) are whitespace — §Whitespace (L171)
  tests: tests/lexer.test.ts:360; tests/lexer.test.ts:367; tests/lexer.test.ts:373
  status: ✅ (fixed by PR fix/s6-whitespace-expansion, issue #72 resolved)
- **S6.3** BOM (0xFEFF) treated as whitespace — §Whitespace (L173)
  tests: tests/lexer.test.ts:161; tests/lexer.test.ts:166; tests/lightbend/testdata/bom.conf (fixture)
  status: ✅ (broadened: BOM is now whitespace anywhere, not only at start-of-input; mid-stream test added)
- **S6.4** ASCII control whitespace (tab, vtab, FF, CR, FS, GS, RS, US) — §Whitespace (L174)
  tests: tests/lexer.test.ts:383; tests/lexer.test.ts:389; tests/lexer.test.ts:394; tests/lexer.test.ts:400; tests/lexer.test.ts:406
  status: ✅ (fixed by PR fix/s6-whitespace-expansion, issue #72 resolved — all 8 chars now recognized)
  note — CR inside `${...}`: the S6 GREEN commit changed CR (0x0D) inside a substitution body from
  "unterminated substitution" error to "consumed as inter-segment whitespace". This is intentional per
  spec §F (newline = LF only; CR is whitespace) and is 3-way-convergent across ts/rs/go.
  Tests pinning this behavior: tests/lexer.test.ts:280 (NBSP), :287 (Zl), :294 (vtab), :301 (CR).
- **S6.5** "newline" means specifically 0x000A (LF) — §Whitespace (L183)
  tests: tests/resolver.test.ts (S6.5 describe block)
  status: ✅

## S7. Duplicate keys and object merging

- **S7.1** Later non-object key overrides earlier — §Duplicate keys (L189)
  tests: tests/resolver.test.ts:56
  status: ✅
- **S7.2** Two object values are merged recursively — §Duplicate keys (L191)
  tests: tests/resolver.test.ts:47
  status: ✅
- **S7.3** Merge: fields in only one object are kept — §Duplicate keys (L199)
  tests: tests/resolver.test.ts:47
  status: ✅
- **S7.4** Merge: non-object field in both → second wins — §Duplicate keys (L201)
  tests: tests/resolver.test.ts:56
  status: ✅
- **S7.5** Merge: object field in both → recursive merge — §Duplicate keys (L203)
  tests: tests/resolver.test.ts:159; tests/lightbend/testdata/equiv02/path-keys.conf (fixture)
  status: ✅
- **S7.6** Intermediate non-object value breaks merge with later object — §Duplicate keys (L207)
  tests: tests/resolver.test.ts (S7.6 describe block)
  status: ✅

## S8. Unquoted strings

- **S8.1** Forbidden characters rejected (``$ " { } [ ] : = , + # ` ^ ? ! @ * & \``) and whitespace — §Unquoted strings (L245)
  tests: tests/lexer.test.ts:191, tests/issue68-path-empty-segment.test.ts (S8.1 describe block)
  status: ✅ — `isUnquotedStart` / `isUnquotedContinue` in src/internal/lexer/lexer.ts now exclude `` ` `` (backtick) alongside the rest of the set (xx.hocon#68, uf01–uf04 fixtures). `(` and `)` remain accepted — they are not spec-forbidden (xx.hocon#34). `+`: until v1.14.0 only a *leading* `+` (and the `+=` operator) was rejected, and a `+` inside an unquoted run was kept as text (`abc+1`, `1e+x`); it is now rejected everywhere except as the exponent sign inside a number run (E8 step 4), matching Lightbend 1.4.6 — see S8.6 and tests/s8-unquoted-starts.test.ts. `:` and `=` after a value are a parse error (#261, uf05–uf12 fixtures); until v1.14.x the parser kept them as text
- **S8.2** `//` inside an unquoted string starts a comment — §Unquoted strings (L248)
  tests: tests/lexer.test.ts:29; tests/comment-start-in-substitution.test.ts (inside `${…}`)
  status: ✅
- **S8.3** Initial token `true`/`false`/`null` parsed as keyword — §Unquoted strings (L250)
  tests: tests/parser.test.ts:66
  status: ✅
- **S8.4** Initial number characters parse as number — §Unquoted strings (L250)
  tests: tests/parser.test.ts:79; tests/lexer.test.ts:117
  status: ✅
- **S8.5** Embedded `true`/`false`/`null`/number become string content — §Unquoted strings (L266)
  tests: tests/lightbend/testdata/equiv01/unquoted.conf (fixture)
  status: ✅
- **S8.6** Unquoted string cannot begin with `0-9` or `-` — §Unquoted strings (L270) *(spec wording is verbatim; the implementation follows the E8 / Lightbend reading — see status note below)*
  tests: tests/s8-unquoted-starts.test.ts (xx.hocon fixtures: 29 success — us01–us14, us16, us17–us30 — and 1 error — us15; plus 2 path-rule regressions, 9 E8 explicit assertions and the Lightbend 1.4.6 `+` table); tests/lexer.test.ts (E8 value-start positive tests for `-foo` and `123abc`); tests/substitution-path-strings.test.ts (path elements inside `${…}`)
  status: ✅ (post-E8 amendment) — xx.hocon E8 rewritten 2026-05-20 (xx.hocon#31 / commit dd102e8) adopts Lightbend's pragmatic reading of HOCON.md L270-276 ("begin" = value-position begin, not token-position). ts.hocon now matches:
  - Value-start `-` not followed by a digit → unquoted text (was lex error). RFC 8259 JSON-number requires a digit after `-`; bare `-` / `-foo` therefore fall outside L270's disallow scope. Lightbend reference produces `{"x":"-foo"}` / `{"x":"-"}`.
  - Value-start digit-leading runs → coerced via `Number()` at the value layer (e.g. `a = 01` → `{"a": 1}`). ts.hocon has no separate `number` token kind, so coercion happens at resolve time on the unquoted token. F3 `01` BREAKING (was `"01"` string under the strict pre-E8 reading).
  - Concat-continuation after value-tokens (e.g. `b = ${a}-bar` → `"foo-bar"`) now accepted — the strict `-` reject at the main tokenize loop's unquoted-start branch has been removed (src/internal/lexer/lexer.ts).
  - `+` rejection retained in both value-start and concat-continuation positions (HOCON `+=` operator reservation).
  - S8.6 is a rule for values: a path element may start with `-`, in a key (E13, `a.-foo = 1`) and inside `${…}` (`${-foo}`, xx.hocon#204).
  - E8 step 4 (us15 `a = 1e+x`): where a token starts like a number (a digit, or `-` and a digit), the lexer takes the maximal `[0-9.eE+-]` run as Lightbend's `pullNumber` does; a `+` in that run is allowed only when the run is a number (`1e+5`, `1.e+5`), and any other `+` outside quotes is a reserved-character `ParseError` (`1e+x`, `1+2`, `1.2.3+build`, `1e+5.5`, `x1e+5`, `abc+1`). Pinned against the Lightbend 1.4.6 table (value and key position, 2026-10-16). Closes the former `it.fails` gap ([#73](https://github.com/o3co/ts.hocon/issues/73)).
- **S8.7** No escape sequences in unquoted strings — §Unquoted strings (L253)
  tests: tests/lexer.test.ts:385
  status: ✅
- **S8.8** Unquoted strings allow control characters except forbidden set — §Unquoted strings (L280)
  tests: tests/lexer.test.ts:392; tests/lexer.test.ts:399
  status: ✅

## S9. Multi-line strings

- **S9.1** `"""..."""` triple-quoted string — §Multi-line strings (L291)
  tests: tests/lexer.test.ts:98; tests/lightbend/testdata/equiv05/triple-quotes.conf (fixture); tests/substitution-path-strings.test.ts (inside `${…}`); tests/triple-quoted-key.test.ts (as a key and an include path)
  status: ✅
- **S9.2** Newlines and whitespace preserved literally — §Multi-line strings (L293)
  tests: tests/lexer.test.ts:98; tests/s9-s13-lightbend-conformance.test.ts (leading-newline case); tests/lightbend/testdata/equiv05/triple-quotes.conf (fixture)
  status: ✅ — the lexer stripped a LEADING newline (spec deviation; Lightbend preserves every character between the quotes — probe 2026-08-18, surfaced by the py.hocon verification wave); fixed 2026-08-18. equiv05 has no leading-newline case, which is how the strip survived the fixture.
- **S9.3** Unicode escapes NOT interpreted inside triple-quoted — §Multi-line strings (L294)
  tests: tests/lightbend/testdata/equiv05/triple-quotes.conf (fixture)
  status: ✅
- **S9.4** Scala-style trailing extra quotes are part of string — §Multi-line strings (L300)
  tests: tests/lightbend/testdata/equiv05/triple-quotes.conf (fixture)
  status: ✅
- **S9.5** Unterminated `"""` raises an error — §Multi-line strings (L291-293, by analogy with quoted strings)
  tests: tests/lexer.test.ts:183
  status: ✅

## S10. Value concatenation

- **S10.1** Simple values + non-newline whitespace → string concat — §Value concatenation (L310)
  tests: tests/lightbend/testdata/equiv01/unquoted.conf (fixture)
  status: ✅
- **S10.2** All arrays → array concatenation — §Value concatenation (L312)
  tests: tests/resolver.test.ts:284
  status: ✅
- **S10.3** All objects → object merge (concatenation) — §Value concatenation (L314)
  tests: tests/resolver.test.ts:159
  status: ✅
- **S10.4** Mixing arrays + objects in concat is an error — §Array and object concatenation (L385)
  tests: tests/resolver.test.ts (S10.4 it blocks), tests/concat-errors.test.ts (ce01, ce02, ce10, ce11, ce14)
  status: ✅ — fixed in Phase 6 #3b; joinPair now throws ResolveError when numericObjectToArray returns null. Closes #75.
- **S10.5** Inner whitespace between simple values preserved — §String value concatenation (L332)
  tests: tests/lightbend/testdata/equiv01/unquoted.conf (fixture)
  status: ✅
- **S10.6** Leading/trailing whitespace around concat discarded — §String value concatenation (L346)
  tests: tests/lightbend/testdata/equiv01/unquoted.conf (fixture)
  status: ✅
- **S10.7** Concatenation does not span a newline — §String value concatenation (L335)
  tests: tests/parser.test.ts:364
  status: ✅
- **S10.8** String concat allowed in field keys — §Value concatenation (L317)
  tests: tests/parser.test.ts (S10.8 it blocks)
  status: ✅ — fixed in #76; `parseKey` accepts space-concat continuations and merges into the LAST segment with literal space. Leading '.' after whitespace stays a path separator per S11.1.
- **S10.9** `true`/`false` stringify to `"true"`/`"false"` in concat — §String value concatenation (L363)
  tests: tests/resolver.test.ts (S10.9 describe block)
  status: ✅
- **S10.10** `null` stringifies to `"null"` in concat — §String value concatenation (L364)
  tests: tests/resolver.test.ts (S10.10 describe block)
  status: ✅
- **S10.11** Numbers stringify as written in the source file — §String value concatenation (L366)
  tests: tests/config.test.ts:183
  status: ✅
- **S10.12** A single non-string value is NOT stringified (type preserved) — §String value concatenation (L376)
  tests: tests/config.test.ts:172
  status: ✅
- **S10.13** Array/object appearing in string concat is an error — §String value concatenation (L373)
  tests: tests/resolver.test.ts (S10.13 it blocks), tests/concat-errors.test.ts (ce03, ce04, ce06, ce12, ce13)
  status: ✅ — fixed in Phase 6 #3b; joinPair now throws ResolveError for array+scalar, scalar+array, object+scalar, scalar+object. Closes #77.
- **S10.14** Whitespace around obj/array substitutions is ignored — §Concatenation with whitespace (L440)
  tests: tests/resolver.test.ts:653,666
  status: ✅ — fixed alongside S15 concat work; `resolveConcat` array-concat branch now filters parser-inserted separator whitespace to match the existing object-concat behavior.
- **S10.15** Quoted whitespace between obj/array substitutions is an error — §Concatenation with whitespace (L442)
  tests: tests/resolver.test.ts (S10.13 it blocks cover object+scalar, which includes quoted-whitespace-as-scalar cases)
  status: ✅ — Phase 6 #3b raises ResolveError for object+scalar; prior wrong-pinning test removed.
- **S10.16** Non-newline whitespace in arrays is concat, not separator — §Arrays without commas or newlines (L447)
  tests: tests/resolver.test.ts (S10.16 describe block)
  status: ✅
- **S10.17** Substitution resolving to an array participates in array concat (`${arr} [x]`) — §Array and object concatenation (L387)
  tests: tests/resolver.test.ts:284
  status: ✅
- **S10.18** Substitution resolving to an object participates in object merge (`${obj} {x:1}`) — §Array and object concatenation (L388)
  tests: tests/resolver.test.ts:214
  status: ✅
- **S10.19** Mixing a substitution-resolved object with a literal array (or vice versa) is an error — §Array and object concatenation (L385-389)
  tests: tests/resolver.test.ts (S10.19 it blocks), tests/concat-errors.test.ts (ce07, ce08)
  status: ✅ — fixed in Phase 6 #3b; substitution-resolved values participate in same joinPair type-check as literals. Closes #79.

## S11. Path expressions

- **S11.1** `.` outside quoted is a path separator — §Path expressions (L483)
  tests: tests/parser.test.ts:34; tests/lightbend/testdata/equiv01/path-keys.conf (fixture); tests/whitespace-next-to-dot-in-substitution.test.ts
  status: ✅
- **S11.2** `.` inside quoted is literal — §Path expressions (L484)
  tests: tests/parser.test.ts:41; tests/lightbend/testdata/subst-tokenize/st03-quoted-dot-in-key.conf (fixture)
  status: ✅
- **S11.3** Numbers retain original string representation in paths — §Path expressions (L489)
  tests: tests/lightbend/testdata/equiv01/path-keys.conf (fixture)
  status: ✅
- **S11.4** `10.0foo` → path `[10, 0foo]` — §Path expressions (L496)
  tests: tests/parser.test.ts:388
  status: ✅
- **S11.5** `foo10.0` → path `[foo10, 0]` — §Path expressions (L498)
  tests: tests/parser.test.ts:395
  status: ✅
- **S11.6** Empty path element must be quoted (`a."".b` ok) — §Path expressions (L515)
  tests: tests/lightbend/testdata/subst-tokenize/st09-empty-quoted-key.conf (fixture)
  status: ✅
- **S11.7** `a..b` and paths starting/ending with `.` are errors — §Path expressions (L517)
  tests: tests/lightbend/testdata/subst-tokenize/st-err09-empty-segment-leading-dot.conf (fixture), tests/issue68-path-empty-segment.test.ts (S11.7 describe block)
  status: ✅ — held in substitution position from the start; the KEY-position path parser silently collapsed the empty segments until xx.hocon#68 (pe01–pe08 fixtures)
- **S11.8** Path expression always stringifies (single `true` → `"true"`) — §Path expressions (L504)
  tests: tests/parser.test.ts:402
  status: ✅
- **S11.9** Substitutions not allowed inside path expressions — §Path expressions (L479)
  tests: tests/parser.test.ts:409
  status: ✅
- **S11.10** Quoted path segments respected in getter API (e.g. `config.get("foo.\"bar.baz\"")`) — §Path expressions (L485)
  tests: tests/config.test.ts:202
  status: ✅

## S12. Paths as keys

- **S12.1** `foo.bar : 42` expands to `foo { bar : 42 }` — §Paths as keys (L530)
  tests: tests/parser.test.ts:34; tests/lightbend/testdata/equiv01/path-keys.conf (fixture)
  status: ✅
- **S12.2** Multi-element keys expand to nested objects — §Paths as keys (L538)
  tests: tests/lightbend/testdata/equiv02/path-keys.conf (fixture)
  status: ✅
- **S12.3** Path keys merge per duplicate-key rules — §Paths as keys (L544)
  tests: tests/lightbend/testdata/equiv02/path-keys.conf (fixture)
  status: ✅
- **S12.4** Whitespace in keys: `a b c : 42` = `"a b c" : 42` — §Paths as keys (L553)
  tests: tests/lightbend/testdata/equiv02/path-keys-weird-whitespace.conf (fixture)
  status: ✅
- **S12.5** `include` may NOT begin a path expression in a key — §Paths as keys (L570)
  tests: tests/parser.test.ts (S12.5 it blocks); tests/include-reservation.test.ts (ir01-ir14)
  status: ✅ (Phase 6 #3e, closes #80)

## S13. Substitutions

- **S13.1** `${path}` is a required substitution — §Substitutions (L579)
  tests: tests/resolver.test.ts:88; tests/lightbend/testdata/equiv01/substitutions.conf (fixture)
  status: ✅
- **S13.2** `${?path}` is an optional substitution — §Substitutions (L579)
  tests: tests/resolver.test.ts:98; tests/lightbend/testdata/subst-tokenize/st15-optional-subst.conf (fixture)
  status: ✅
- **S13.3** `${?` is exactly 3 chars (no whitespace before `?`) — §Substitutions (L584)
  tests: tests/resolver.test.ts:715
  status: ✅
- **S13.4** Resolver MAY consult external sources (env vars, system properties) for unresolved substitutions — §Substitutions (L588) (concrete env behavior → S26)
  tests: tests/parse.test.ts:35
  status: ✅
- **S13.5** Substitutions are NOT parsed inside quoted strings — §Substitutions (L593)
  tests: tests/resolver.test.ts:721
  status: ✅
- **S13.6** Substitution paths are absolute (rooted at config root) — §Substitutions (L603)
  tests: tests/resolver.test.ts:93
  status: ✅
- **S13.7** Substitution resolution is last step (can look forward) — §Substitutions (L607)
  tests: tests/resolver.test.ts:152
  status: ✅
- **S13.8** Substitution sees the latest-assigned (merged) value — §Substitutions (L612)
  tests: tests/resolver.test.ts:213
  status: ✅
- **S13.9** `null` in config blocks env var lookup — §Substitutions (L618)
  tests: tests/resolver.test.ts:728
  status: ✅
- **S13.10** Required substitution undefined → error — §Substitutions (L627)
  tests: tests/resolver.test.ts:126; tests/parse.test.ts:51
  status: ✅
- **S13.11** Optional undefined in field value → field not created — §Substitutions (L632)
  tests: tests/resolver.test.ts:103; tests/lightbend/testdata/equiv04/missing-substitutions.conf (fixture)
  status: ✅
- **S13.12** Optional undefined in array element → element not added — §Substitutions (L635)
  tests: tests/s9-s13-lightbend-conformance.test.ts (element omitted; literal null kept; nested arrays; concat-element remainder)
  status: ✅ — the previous ✅ was a stale citation: equiv04/missing-substitutions.conf contains no array-element case, and the resolver actually null-filled the element ([1, null, 3]; Lightbend yields [1, 3] — probe 2026-08-18, surfaced by the py.hocon verification wave). Fixed 2026-08-18.
- **S13.13** Optional undefined in string concat → empty string — §Substitutions (L636)
  tests: tests/resolver.test.ts:737
  status: ✅
- **S13.14** Optional undefined in obj/array concat → empty obj/array — §Substitutions (L637)
  tests: tests/resolver.test.ts:753 (array variant); tests/resolver.test.ts:764 (object variant)
  status: ✅ — fixed alongside S15 concat work; missing optional substitution no longer leaves a whitespace artefact in the array result.
- **S13.15** `foo : ${?bar}${?baz}` skipped only when BOTH undefined — §Substitutions (L640)
  tests: tests/resolver.test.ts:274
  status: ✅
- **S13.16** Substitutions only in field values / array elements — §Substitutions (L644)
  tests: tests/parser.test.ts:434
  status: ✅
- **S13.17** Single-substitution value preserves type — §Substitutions (L648)
  tests: tests/resolver.test.ts:88
  status: ✅
- **S13.18** Substitution in multi-value concat becomes string — §Substitutions (L650)
  tests: tests/resolver.test.ts:142; tests/parse.test.ts:31
  status: ✅
- **S13.19** Unterminated `${...}` (missing closing `}`) is rejected — §Substitutions syntax requires closing `}` (L579)
  tests: tests/lexer.test.ts:179; tests/lightbend/testdata/subst-tokenize/st-err05-unterminated-subst.conf (fixture)
  status: ✅

### S13a. Self-referential substitutions

- **S13a.1** `path : ${path}` resolves to prior `path` value — §Self-Referential (L666)
  tests: tests/resolver.test.ts:135
  status: ✅
- **S13a.2** Self-ref to overridden field works in merge — §Self-Referential (L748)
  tests: tests/resolver.test.ts:213
  status: ✅
- **S13a.3** Self-ref before any prior value → undefined → error — §Self-Referential (L767)
  tests: tests/resolver.test.ts (S13a.3 describe block)
  status: ✅ — an error either way. Since the resolution layer (xx.hocon
  docs/resolution-model.md §4.4, E23-am3, Lightbend 1.4.10), `a = ${a}` with a single
  assignment makes no look-back view and is a cycle (`… is part of a cycle`), even with
  `a` set in the environment; the bottom entry of a stacked field (`a = ${a}`,
  `a = {k : 1}`) is the "undefined" classification (`could not resolve substitution`).
- **S13a.4** Optional self-ref `${?foo}` disappears silently — §Self-Referential (L776)
  tests: tests/resolver.test.ts:291
  status: ✅
- **S13a.5** Substitution hidden by later non-object → no error — §Self-Referential (L780)
  tests: tests/resolver.test.ts:222
  status: ✅
- **S13a.6** Cycle inside object `a : { b : ${a} }` → error — §Self-Referential (L688)
  tests: tests/resolver.test.ts:148
  status: ✅
- **S13a.7** Cycle inside array `a : [${a}]` → error — §Self-Referential (L689)
  tests: tests/resolver.test.ts:148
  status: ✅
- **S13a.8** Two-step cycle `bar : ${foo}; foo : ${bar}` → error — §Self-Referential (L857)
  tests: tests/resolver.test.ts:148; tests/lightbend/testdata/cycle.conf (fixture)
  status: ✅
- **S13a.9** Multi-step cycle `a→b→c→a` → error — §Self-Referential (L862)
  tests: tests/resolver.test.ts:148
  status: ✅
- **S13a.10** Substitution memoized by instance, not by path — §Self-Referential (L885)
  out-of-scope: Internal resolver implementation detail. Two `${b}` substitutions at
  different file positions naturally see the same lookup result (the final merged config)
  regardless of whether memoization is keyed by instance or by path, because the config
  is non-self-referential in any valid observable test. The spec rule constrains resolver
  internals to prevent observable differences in self-referential edge cases, but no
  black-box input/output test can distinguish "memoized by instance" from "resolved
  independently" via the public API. See resolver.test.ts comment at S13a.10 for details.
  tests: — (internal memoization semantics — not externally observable)
  status: ➖
- **S13a.11** Object can refer to its own descendant (`bar : { foo : 42, baz : ${bar.foo} }`) — §Self-Referential (L806)
  tests: tests/resolver.test.ts:227
  status: ✅
- **S13a.12** Self-ref in path expression `${foo.a}` resolves to "below" — §Self-Referential (L791)
  tests: tests/s13a12-prefix-self-ref.test.ts
  status: ✅ — Fixed 2026-08-18. The previous ✅ was a misclassification (stale test
  pointer): a 2026-08-18 cross-impl probe showed the spec example
  `foo:{a:{c:1}}; foo:${foo.a}; foo:{a:2}` yielded `{a:2}` (c lost) in all four
  siblings — the prefix direction (`foo` ⊏ `foo.a`) was missing from self-reference
  detection, so the substitution resolved against the final tree ("above") instead of
  the stack "below". Fixed in the fold (prefix self-refs fold at prior-save time,
  standalone occurrences forming a merge layer) and in resolveSubst (standing prefix
  self-refs resolve via the field's prior + remainder navigation; a miss takes the
  undefined classification). Non-self-ref delayed merge was always correct.
- **S13a.13** `a = ${?a}foo` resolves to `"foo"` (look-back undefined) — §Self-Referential (L841)
  tests: tests/resolver.test.ts:766, tests/s13a13-self-ref-lookback.test.ts (sr01–sr11)
  status: ✅ Fix landed in cluster 3f via resolver short-circuit when no prior value exists (see #84).
- **S13a.14** Mutually-referring object fields (`bar.a = ${foo.d}; foo.c = ${bar.b}`) resolve lazily without false cycle — §Self-Referential (L825-834)
  tests: tests/resolver.test.ts:227
  status: ✅

### S13b. `+=` field separator

- **S13b.1** `a += b` expands to `a = ${?a} [b]` — §`+=` field separator (L725)
  tests: tests/resolver.test.ts:67; tests/parse.test.ts:186
  status: ✅
- **S13b.2** `+=` on non-array prior value → error — §`+=` field separator (L732)
  tests: tests/resolver.test.ts:731,735,739 (S13b.2 error assertions: number scalar, string scalar, object prior)
  status: ✅ — the resolver now errors instead of wrapping the scalar as a single-element array ([#81](https://github.com/o3co/ts.hocon/issues/81) fixed); numeric-keyed-object prior still succeeds via S15.3, matching the `${?a} [b]` desugar.

- **S13b.3** `+=` works on first mention of key (no prior `=`) — §`+=` field separator (L734)
  tests: tests/resolver.test.ts:74
  status: ✅

### S13c. List values from environment variables

- **S13c.1** `${X[]}` looks up `X_0`, `X_1`, ... env vars — §List values from env (L900)
  tests: tests/env-var-list.test.ts (ev01-basic); tests/resolver.test.ts (S13c describe block)
  status: ✅ — lexer parses `[]` suffix (src/internal/lexer/lexer.ts `parseListSuffix`); resolver scans `NAME_0`, `NAME_1`, … (src/internal/resolver/substitution-resolver.ts `resolveEnvList`). Also honours E6 (config-wins) and E7 (whitespace before `[]`).
- **S13c.2** Stops at first missing index — §List values from env (L905)
  tests: tests/env-var-list.test.ts (ev02-stops-at-gap); tests/resolver.test.ts (S13c describe block)
  status: ✅ — stop condition is key-absent (not empty-string value); empty-string elements are preserved (ev10).
- **S13c.3** `${X[]}` no elements → required error — §List values from env (L910)
  tests: tests/env-var-list.test.ts (ev03-required-no-elements, ev12a); tests/resolver.test.ts (S13c describe block)
  status: ✅ — `resolveEnvList` returns undefined when no `_0` found; caller throws ResolveError for required form.
- **S13c.4** `${?X[]}` no elements → undefined / removed — §List values from env (L912)
  tests: tests/env-var-list.test.ts (ev04-optional-no-elements, ev12b); tests/resolver.test.ts (S13c describe block)
  status: ✅ — optional form returns undefined (key removed from result object).
- **S13c.5** `[]` suffix supported only for env vars (not config / sys props) — §List values from env (L902)
  tests: tests/env-var-list.test.ts (ev12a, ev12b); tests/resolver.test.ts (S13c.5 scalar-suppression cases)
  status: ✅ — when `listSuffix=true` and no `_0` is found, resolver does NOT fall through to scalar env fallback. S13c.5 enforcement is in `resolveSubst` (src/internal/resolver/substitution-resolver.ts) — the `s.listSuffix` branch returns before the scalar env path.
  notes: E6 (config-defined wins, ev05) and E7 (whitespace before `[]`, ev09) are also implemented — see extra-spec-conventions.md.

## S14. Includes

### S14a. Include syntax

- **S14a.1** `include "filename"` (heuristic) — §Include syntax (L925)
  tests: tests/parser.test.ts:131; tests/resolver.test.ts:255; tests/triple-quoted-key.test.ts (with a triple-quoted path)
  status: ✅
- **S14a.2** `include url("...")` — §Include syntax (L927)
  out-of-scope: URL fetching is unsupported by design; declared as a Known Limitation in each implementation's README. HOCON.md L1175-1177 permits this: "Implementations need not support files, Java resources, or URLs."
  tests: —
  status: ➖
- **S14a.3** `include file("...")` — §Include syntax (L927)
  tests: tests/parser.test.ts:139; tests/resolver.test.ts:545
  status: ✅
- **S14a.4** `include classpath("...")` — §Include syntax (L927)
  out-of-scope: classpath resources are a JVM-only concept; non-JVM implementations have no equivalent loader.
  tests: —
  status: ➖
- **S14a.5** `include required(...)` — §Include syntax (L930)
  tests: tests/parser.test.ts:146; tests/resolver.test.ts:344
  status: ✅
- **S14a.6** Unquoted `include` at non-start-of-key is literal — §Include syntax (L962)
  tests: tests/parser.test.ts:439
  status: ✅
- **S14a.7** Whitespace allowed between `include` and resource name (incl. newlines) — §Include syntax (L952)
  tests: tests/lightbend/testdata/test03.conf (fixture); tests/resolver.test.ts (S14a.7 describe block)
  status: ✅
- **S14a.8** No value concatenation on include argument — §Include syntax (L957)
  tests: tests/parser.test.ts:447
  status: ✅
- **S14a.9** No substitutions in include argument — §Include syntax (L959)
  tests: tests/parser.test.ts:452
  status: ✅
- **S14a.10** Include argument must be quoted string — §Include syntax (L958)
  tests: tests/parser.test.ts:282
  status: ✅
- **S14a.11** `"include"` (quoted) is just a normal key — §Include syntax (L977)
  tests: tests/config.test.ts (S14a.11 describe block)
  status: ✅

### S14b. Include semantics: merging

- **S14b.1** Included root must be an object (array → error) — §Include semantics: merging (L993)
  tests: tests/resolver.test.ts:781; tests/spec-s3-5-array-root.test.ts (include + package variants)
  status: ✅ — Diagnostics improved with S3.5 (2026-07-23): the include loader now raises
  `ResolveError` "included file has array at file root … (HOCON.md L993-994)" naming the
  included source, instead of the parser's generic "expected key" syntax error.
- **S14b.2** Included keys merge per duplicate-key rules — §Include semantics: merging (L997)
  tests: tests/resolver.test.ts:255
  status: ✅
- **S14b.3** Earlier-in-including value + included → merged/overridden — §Include semantics: merging (L1000)
  tests: tests/resolver.test.ts:255
  status: ✅
- **S14b.4** Later-in-including value overrides included — §Include semantics: merging (L1004)
  tests: tests/resolver.test.ts:255
  status: ✅

### S14c. Include semantics: substitution

- **S14c.1** Substitutions in included file are relativized to including scope — §Include semantics: substitution (L1019)
  tests: tests/resolver.test.ts:403
  status: ✅
- **S14c.2** Original (non-relativized) path also tried as fallback — §Include semantics: substitution (L1048)
  tests: tests/resolver.test.ts:453 (S14c.2: relativized substitution falls back to original-path config)
  status: ✅
  note: Previously mis-classified — resolver.test.ts:421 ('relativizes substitution paths at single nesting
        level') tests S14c.1 relativization (inner-scope lookup hits), not S14c.2 fallback (inner-scope
        lookup misses, falls back to original path). Fixed in xx.hocon#22 C4 (2026-05-26).

### S14d. Include semantics: missing / required

- **S14d.1** Missing optional include silently ignored — §Include semantics: missing files (L1053)
  tests: tests/resolver.test.ts:323; tests/parse.test.ts:262
  status: ✅
- **S14d.2** Missing `required(...)` include → error — §Include semantics: missing files (L1057)
  tests: tests/resolver.test.ts:344; tests/parse.test.ts:406
  status: ✅
- **S14d.3** Non-missing IO errors NOT swallowed — §Include semantics: missing files (L1069)
  tests: tests/resolver.test.ts:356; tests/parse.test.ts:424
  status: ✅

### S14e. Include semantics: file formats & extensions

- **S14e.1** Extensionless basename probes multiple extensions — §Include semantics: file formats (L1080)
  tests: tests/resolver.test.ts:314; tests/parse.test.ts:244
  status: ✅
- **S14e.2** Multiple matching extensions all loaded — §Include semantics: file formats (L1088)
  tests: tests/resolver.test.ts:459
  status: ✅
- **S14e.3** Load order: `.properties` → `.json` → `.conf` — §Include semantics: file formats (L1091)
  tests: tests/resolver.test.ts:473
  status: ✅
- **S14e.4** URL include: no extension probing (exact URL only) — §Include semantics: file formats (L1103)
  out-of-scope: URL include unsupported; see S14a.2.
  tests: —
  status: ➖
- **S14e.5** URL include: format from Content-Type or URL path extension — §Include semantics: file formats (L1104)
  out-of-scope: URL include unsupported; see S14a.2.
  tests: —
  status: ➖

### S14f. Include semantics: locating resources

- **S14f.1** Quoted-string heuristic: URL if valid protocol — §Include semantics: locating (L1115)
  out-of-scope: URL include unsupported; see S14a.2. The heuristic that distinguishes URL strings from filenames is moot when no URL form is supported.
  tests: —
  status: ➖
- **S14f.2** Otherwise treated as file/resource adjacent to including — §Include semantics: locating (L1117)
  tests: tests/resolver.test.ts:606
  status: ✅
- **S14f.3** Filesystem: relative path = relative to including dir (NOT cwd) — §Include semantics: locating (L1154)
  tests: tests/parse.test.ts:110; tests/resolver.test.ts:606
  status: ✅
- **S14f.4** Filesystem: absolute path preserved — §Include semantics: locating (L1152)
  tests: tests/resolver.test.ts:568
  status: ✅
- **S14f.5** Filesystem: fall back to classpath on not-found — §Include semantics: locating (L1158)
  out-of-scope: classpath is JVM-only; see S14a.4.
  tests: —
  status: ➖
- **S14f.6** URL: "adjacent to" computed from URL path component — §Include semantics: locating (L1169)
  out-of-scope: URL include unsupported; see S14a.2.
  tests: —
  status: ➖
- **S14f.7** `url()`/`file()`/`classpath()` arguments NOT relativized — §Include semantics: locating (L1179)
  tests: tests/resolver.test.ts:545
  status: ✅
- **S14f.8** `file:` URLs follow plain-filename filesystem semantics — §Include semantics: locating (L1171-1172)
  out-of-scope: URL include unsupported; see S14a.2. `file:` URLs are reachable only via `include url()`, which is not implemented.
  tests: —
  status: ➖

## S15. Numerically-indexed objects to arrays

- **S15.1** `{"0":"a","1":"b"}` → `["a","b"]` when array context — §Conversion (L1191)
  tests: tests/config.test.ts:440 (Phase 4 spec form, now passing); tests/numeric-array.test.ts (helper unit tests); tests/s15-numeric-obj-array.test.ts (xx.hocon na01 fixture)
  status: ✅
  `getList()` invokes `numericObjectToArray` (`src/value/numeric-array.ts`) before the type check, converting numeric-keyed objects to arrays per spec.
- **S15.2** Conversion is lazy (only on type-required access) — §Conversion (L1204)
  tests: tests/config.test.ts:447; tests/s15-numeric-obj-array.test.ts (xx.hocon na02 fixture)
  status: ✅
  `get()`/`getConfig()` do not invoke `numericObjectToArray`; only list-typed accessors trigger conversion. Explicit guard, not incidental.
- **S15.3** Conversion in concatenation when list expected — §Conversion (L1210)
  tests: tests/config.test.ts:454 (Phase 4 spec form, now passing); tests/s15-numeric-obj-array.test.ts (xx.hocon na03a/b/c/d/e fixtures including the NORMATIVE multi-piece left-to-right pairwise fold)
  status: ✅
  `src/internal/resolver/substitution-resolver.ts:resolveConcat` performs a true left-to-right pairwise fold (per spec §"Multi-piece concat") over non-separator resolved values — adjacent Objects are merged first via S10.3, then `numericObjectToArray` is invoked when the partner is an Array. Verified by `na03e-multi-piece-overlap.conf` (overlapping numeric keys). Note: the function no longer has a distinct "array-concat branch"; all type-pair dispatch happens inside the fold's `joinPair` helper.
- **S15.4** Empty object NOT converted — §Conversion (L1212)
  tests: tests/config.test.ts:460; tests/s15-numeric-obj-array.test.ts (xx.hocon na04 fixture)
  status: ✅
  `numericObjectToArray` returns `null` on empty objects; `getList` then throws `ConfigError`. Explicit empty-guard, not incidental.
- **S15.5** Non-integer keys ignored during conversion — §Conversion (L1214)
  tests: tests/config.test.ts:466; tests/s15-numeric-obj-array.test.ts (xx.hocon na05 fixture)
  status: ✅
  Pre-filter regex `^(0|[1-9][0-9]*)$` in `numericObjectToArray` rejects non-integer keys before parsing.
- **S15.6** Missing indices compacted in resulting array — §Conversion (L1216)
  tests: tests/config.test.ts:472; tests/s15-numeric-obj-array.test.ts (xx.hocon na06 fixture)
  status: ✅
  After eligibility filtering and integer parsing, entries are sorted by integer ascending and projected to a value array — gaps eliminated.
- **S15.7** Sorted by integer key value — §Conversion (L1216)
  tests: tests/config.test.ts:478; tests/s15-numeric-obj-array.test.ts (xx.hocon na07 fixture)
  status: ✅
  Same sort step as S15.6.

## S16. MIME Type

- **S16.1** Content-Type for HOCON resources is `application/hocon` — §MIME Type (L1223)
  out-of-scope: these implementations are parsers, not HTTP servers — they do not produce or advertise a Content-Type. The header is set by whoever serves a `.conf` file over HTTP.
  tests: —
  status: ➖

## S17. Automatic type conversions

- **S17.1** number → string (JSON-valid form) — §Automatic type conversions (L1235)
  tests: tests/config.test.ts:35
  status: ✅
- **S17.2** boolean → string ("true" / "false") — §Automatic type conversions (L1237)
  tests: tests/config.test.ts:178
  status: ✅
- **S17.3** string → number (JSON rules) — §Automatic type conversions (L1238)
  tests: tests/config.test.ts:44; tests/coerce.test.ts:31
  status: ✅
- **S17.4** string → bool: `true`/`yes`/`on`/`false`/`no`/`off` — §Automatic type conversions (L1239)
  tests: tests/config.test.ts:79; tests/coerce.test.ts:5
  status: ✅
- **S17.5** `"null"` → null when null requested — §Automatic type conversions (L1244)
  out-of-scope: spec L1244 describes conversion when **null type is explicitly requested** via a typed accessor. ts.hocon's API surface does not include a `getNull()` or null-requesting accessor — `get()` returns JS `null` naturally based on stored value type, with no conversion path from the string `"null"`. The spec clause is structurally inapplicable to ts.hocon's API model. Aligns with rs.hocon's identical determination (see [rs.hocon#81](https://github.com/o3co/rs.hocon/pull/81)).
  tests: tests/config.test.ts:507 — kept as a sanity check that quoted `"null"` is stored as a string scalar and unquoted `null` is stored as the null scalar; no type-conversion is exercised.
  status: ➖
- **S17.6** null → other type: error — §Automatic type conversions (L1252)
  tests: tests/config.test.ts (S17.6 describe block: getString/getNumber/getBoolean/getList on null all throw)
  status: ✅ — all four typed accessors throw `ConfigError` on a null value ([#88](https://github.com/o3co/ts.hocon/issues/88) fixed; `getString` no longer returns the string `"null"`).

- **S17.7** object → other type: error — §Automatic type conversions (L1254)
  tests: tests/config.test.ts:549
  status: ✅
  `getString()`, `getNumber()`, `getBoolean()`, and `getList()` all throw `ConfigError` when the value is an object.
- **S17.8** array → other (except numeric-indexed): error — §Automatic type conversions (L1255)
  tests: tests/config.test.ts:572
  status: ✅
  `getString()`, `getNumber()`, `getBoolean()`, and `getConfig()` all throw `ConfigError` when the value is an array.

## S18. Units format

- **S18.1** Number value taken as default unit — §Units format (L1279)
  tests: tests/config.test.ts (S18.1 describe block), tests/s18-units-default.test.ts (ud01-ud20, ub01-ub13), tests/e20-exact-unit-arithmetic.test.ts
  status: ✅
  notes: Fixed in Phase 6 #3d (branch fix/s18-duration-default-unit): no unit means the default
  unit (ms for a duration, bytes for a byte size), and the same fix resolves S18.4. Since E20 the
  number is read from its source text as an exact decimal and multiplied exactly (BigInt): a
  duration is rounded once in the output unit, a byte size is truncated toward zero first
  (`splitUnitText`, `parseDuration` and `parseBytes` in `src/coerce.ts`). Since E21 a duration that is
  not a finite number is an error. The number is the Java double grammar Lightbend reads, exponent
  included (`"1e+5ms"`, `t = 1e3`; xx.hocon#111), folded into the exact arithmetic; a huge exponent is
  settled from the digit count before any power of ten is built. `trimHoconWs()` uses the HOCON_WS
  character set instead of stdlib `trim()`; the scanner accepts a `+` prefix.
- **S18.2** String parsed as: optional ws + number + ws + unit + ws — §Units format (L1281-1294)
  tests: tests/config.test.ts:239
  status: ✅
- **S18.3** Unit name letters-only (Unicode L* / `isLetter`) — §Units format (L1287)
  tests: tests/config.test.ts (S18.3 describe block)
  status: ✅
  notes: Effectively enforced via the unit-name map lookup in `parseDuration`/`parseBytes`.
  Unknown units (including those with digits or hyphens) produce `NaN` → `ConfigError`.
  No explicit letter-only character check runs, but the outcome is conformant for all
  tested inputs. ⚠️ would apply only if a non-letter unit string happened to match a
  map key — which is structurally impossible given the map's contents.
- **S18.4** String with no unit → interpreted with default unit — §Units format (L1290)
  tests: tests/config.test.ts (S18.4 describe block), tests/s18-units-default.test.ts (ud01-ud20, ub01-ub13, un01-un03, up01-up05), tests/e20-exact-unit-arithmetic.test.ts
  status: ✅
  notes: Fixed in Phase 6 #3d alongside S18.1 — same fix site. Number values (S18.1) and
  strings (S18.4) take the same path, since both read `v.raw`. Fractional duration strings
  (e.g. `"500.5"`) are accepted and read exactly (E20: `"1.001s"` is 1001 ms, where Lightbend's
  double product gives 1000.999999 ms, a deliberate divergence). Fractional byte strings
  (e.g. `"1024.5"`) are accepted and truncated toward zero after the exact product (Lightbend
  `BigDecimal.toBigInteger()` parity). `getBytes()` rejects negative byte sizes
  (Lightbend positive-only accessor invariant). A duration that is not a finite number is an
  error (E21). xx.hocon fixtures ud01-ud20, ub01-ub13, un01-un03 pass. Period fixtures up01-up05 pass with `getPeriod` (S20): a bare integer is days, and
  `"7.5"` is rejected (integer only, Lightbend `Integer.parseInt`).

## S19. Duration format

- **S19.1** `ns` / `nano` / `nanos` / `nanosecond` / `nanoseconds` — §Duration format (L1307)
  tests: tests/config.test.ts:264; tests/s19-s21-lightbend-units.test.ts (bare alias forms)
  status: ✅ — the bare `nano`/`nanos` aliases were missing from the table (the prior ✅ pinned only the forms that existed); added 2026-08-18 in the four-impl units audit.
- **S19.2** `us` / `micro` / `micros` / `microsecond` / `microseconds` — §Duration format (L1308)
  tests: tests/config.test.ts:269; tests/s19-s21-lightbend-units.test.ts (bare alias forms)
  status: ✅ — the bare `micro`/`micros` aliases were missing; added 2026-08-18.
- **S19.3** `ms` / `milli` / `millis` / `millisecond` / `milliseconds` — §Duration format (L1309)
  tests: tests/config.test.ts:259; tests/s19-s21-lightbend-units.test.ts (bare alias forms)
  status: ✅ — the bare `milli`/`millis` aliases were missing; added 2026-08-18.
- **S19.4** `s` / `second` / `seconds` — §Duration format (L1310)
  tests: tests/config.test.ts:239; tests/config.test.ts:274
  status: ✅
- **S19.5** `m` / `minute` / `minutes` — §Duration format (L1311)
  tests: tests/config.test.ts:244
  status: ✅
- **S19.6** `h` / `hour` / `hours` — §Duration format (L1312)
  tests: tests/config.test.ts:249
  status: ✅
- **S19.7** `d` / `day` / `days` — §Duration format (L1313)
  tests: tests/config.test.ts:254
  status: ✅
- **S19.8** Duration unit names are case sensitive (lowercase only) — §Duration format (L1304)
  tests: tests/config.test.ts (S19.8 describe block)
  status: ✅
  notes: `parseDuration` matches the unit string case-sensitively against the lowercase
  unit map; `"5 MS"`, `"5 Seconds"`, `"5 DAYS"` throw `ConfigError`, lowercase units are
  accepted. The former `.toLowerCase()` on the unit was removed (BREAKING: previously
  accepted non-lowercase units are now rejected per spec L1304).

## S20. Period format

- **S20.1** `d` / `day` / `days` — §Period Format (L1327)
  tests: tests/s20-period.test.ts; tests/s18-units-default.test.ts (up01-up05); tests/zod-unit-markers.test.ts (hocon.period)
  status: ✅
  notes: `Config.getPeriod(path)` returns a `Period` (`{ years, months, days }`), at parity with rs.hocon
  `get_period` and py.hocon `get_period` (o3co/xx.hocon#102). Integer only, case-sensitive lowercase units,
  a bare integer is days, negative values allowed, each component within the i32 range. Rules live in
  `readPeriod` (coerce.ts); the getter and the `hocon.period()` Zod marker both read through it.
- **S20.2** `w` / `week` / `weeks` — §Period Format (L1328)
  tests: tests/s20-period.test.ts; tests/s18-units-default.test.ts (up05)
  status: ✅
  notes: weeks are folded into days (`2w` → 14 days), as `java.time.Period.ofWeeks` does; the i32 range is
  checked after folding.
- **S20.3** `m` / `mo` / `month` / `months` — §Period Format (L1329)
  tests: tests/s20-period.test.ts
  status: ✅
- **S20.4** `y` / `year` / `years` — §Period Format (L1333)
  tests: tests/s20-period.test.ts
  status: ✅

## S21. Size in bytes format

- **S21.1** `B` / `b` / `byte` / `bytes` — §Size in bytes format (L1361)
  tests: tests/config.test.ts:313
  status: ✅
- **S21.2** Powers of 10 (kB, MB, GB, TB, PB, EB, ZB, YB + long forms) — §Size in bytes format (L1365)
  tests: tests/config.test.ts:318; tests/config.test.ts:328; tests/s19-s21-lightbend-units.test.ts (PB–YB, case-sensitivity)
  status: ✅ — the prior ✅ over-claimed: the table stopped at TB, was keyed `KB`, and a case-insensitive fallback accepted spellings Lightbend rejects. Aligned 2026-08-18 to the exact Lightbend set (probe): `kB` is the one kilo-decimal spelling (`KB`/`kb` are errors), decimals run through `YB`, long forms are lowercase only. EB+ magnitudes at count ≥1 exceed the 2^53 guard, so those rows pin unit recognition with fractional counts.
- **S21.3** Powers of 2 (K/Ki/KiB, M/Mi/MiB, ...) — §Size in bytes format (L1376)
  tests: tests/config.test.ts:323; tests/config.test.ts:333; tests/s19-s21-lightbend-units.test.ts (Pi–Yi, `kiB`/`ki` rejected)
  status: ✅ — extended 2026-08-18 through `Yi`/`YiB` + long forms; binary prefixes are capital-first exactly (`Ki`, never `ki`).
- **S21.4** Single-letter abbreviations → powers of 2 (java -Xmx convention) — §Size in bytes format (L1385)
  tests: tests/spec-s21-4-single-letter-bytes.test.ts; tests/conformance/byte-single-letter.test.ts; tests/config.test.ts (S21.4 block); tests/s18-units-default.test.ts (ub05); tests/s19-s21-lightbend-units.test.ts (Z/z/Y/y)
  status: ✅ — the ladder now runs through `Z`/`Y` (both cases, matching Lightbend); the old "Z/Y deferred" note is resolved via fractional-count pins under the 2^53 guard.
  notes: Fixed in Phase 6 #3h; completed 2026-08-18. `BYTE_UNITS` in `src/coerce.ts` includes the
  full single-letter ladder K/k…Y/y as powers-of-two per HOCON.md L1385. Values exceeding
  `Number.MAX_SAFE_INTEGER` (e.g. 1E = 2^60, any count ≥ 1 of Z/Y) are an error: `getBytes` throws
  `ConfigError` with the path (it threw `RangeError` before; see CHANGELOG), and
  the Zod marker fails validation. Z/z/Y/y are recognised units whose valid uses are fractional
  counts under the guard.
- **S21.5** Fractional values supported (`0.5M`) — §Units format (L1281-1294) + §Size in bytes (L1335-1342)
  tests: tests/config.test.ts:384
  status: ✅

## S22. Config object merging API

- **S22.1** `merge(A, B)` semantics = duplicate-key behavior — §Config object merging (L1402)
  tests: tests/config.test.ts:157
  status: ✅
- **S22.2** Intermediate non-object hides earlier object across files — §Config object merging (L1406)
  tests: tests/config.test.ts (S22.2 describe block)
  status: ✅ — `c1({a:{x:1}}).withFallback(c2({a:42})).withFallback(c3({a:{y:2}}))` → `{a:{x:1}}` per spec L1410-1417; the non-object `42` prevents the merge across the barrier. Adjacent-object merge and non-object-wins sub-rules pinned in the same block.

- **S22.3** Setting key to null clears earlier object value — §Config object merging (L1436)
  tests: tests/config.test.ts (S22.3 describe block)
  status: ✅

## S23. Java properties mapping

- **S23.1** Split key on `.` preserving empty strings — §Java properties (L1450)
  tests: tests/properties.test.ts:30
  status: ✅
- **S23.2** Empty path elements (leading/trailing) preserved — §Java properties (L1456)
  tests: tests/properties.test.ts (S23.2 describe block)
  status: ✅
- **S23.3** Properties values are always strings — §Java properties (L1471)
  tests: tests/properties.test.ts:37; tests/parse.test.ts:386
  status: ✅
- **S23.4** Object wins over string on conflicting key — §Java properties (L1485)
  tests: tests/spec-s23-4-properties-object-wins.test.ts; tests/conformance/properties-conflict.test.ts; tests/properties.test.ts (S23.4 describe block)
  status: ✅
  notes: Fixed in Phase 6 #3h. `parseProperties()` in `src/internal/properties/properties.ts`
  now collects all pairs and sorts by key before calling `setNested`, ensuring input-order
  independence. `setNested` last-segment write guards on existing-object presence (object wins).
  The reverse order (string first, dotted key second) already works correctly.
- **S23.5** Multi-line values (backslash continuation) — §Note on Java properties similarity (L1587)
  tests: tests/properties.test.ts (continuations, even-run backslashes, continuation into `#`, whitespace separator); tests/conformance/properties-syntax.test.ts (ps01, ps03, ps04)
  status: ✅ — In scope since 2026-07-24 (was ➖). `parseProperties` gained a logical-line/escape layer; the out-of-scope rationale assumed a full Java properties reader was expensive, which it is not.
- **S23.6** Unicode escapes in `.properties` — §Note on Java properties similarity (L1587)
  tests: tests/properties.test.ts (escape set, escaped separators, surrogate pair, malformed escape); tests/conformance/properties-syntax.test.ts (ps02, ps05)
  status: ✅ — In scope since 2026-07-24 (was ➖). A `\uXXXX` becomes one UTF-16 code unit, so an adjacent surrogate pair forms its astral character on its own and a lone surrogate is representable — the same as Java. go.hocon and rs.hocon must reject a lone surrogate instead (S1.2.6).

## S24. Conventional config files (JVM)

- **S24.1** `reference.conf` classpath merge — §Conventional configuration files (L1502)
  out-of-scope: relies on classpath resource resolution (see S14a.4).
  tests: —
  status: ➖
- **S24.2** `application.{conf,json,properties}` default load — §Conventional configuration files (L1506)
  out-of-scope: relies on classpath resource resolution (see S14a.4).
  tests: —
  status: ➖

## S25. System property override

- **S25.1** System properties override config file values — §Conventional override (L1530)
  out-of-scope: JVM system properties are a JVM-only mechanism; non-JVM runtimes use environment variables or library-specific overrides.
  tests: —
  status: ➖

## S26. Substitution fallback to environment variables

- **S26.1** Env var lookup when substitution not in config tree — §Substitution fallback (L1536)
  tests: tests/resolver.test.ts:130; tests/parse.test.ts:35
  status: ✅
- **S26.2** Empty env var preserved as empty string (not undefined) — §Substitution fallback (L1558)
  tests: tests/config.test.ts (S26.2 describe block)
  status: ✅
- **S26.3** Env var SecurityException → treated as not present — §Substitution fallback (L1560)
  out-of-scope: `SecurityException` is a JVM-specific exception type; non-JVM runtimes have no equivalent guard at this layer.
  tests: —
  status: ➖
- **S26.4** Env vars always become strings (with auto type conversion) — §Substitution fallback (L1563)
  tests: tests/resolver.test.ts:113
  status: ✅
