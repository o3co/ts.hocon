import { ParseError } from '../../errors.js'
import type { Segment, SubstPayload, Token, TokenKind } from './token.js'

/**
 * Returns true if `ch` is a HOCON whitespace character per spec §Whitespace
 * (HOCON.md L165-184). This is the canonical single-source predicate; all
 * lexer call sites route through it: the main loop whitespace-skip, the
 * substitution body inter-segment whitespace skip, `isUnquotedSubstChar`,
 * `isUnquotedStart`, and `isUnquotedContinue`.
 *
 * HOCON_WS = Java Character.isWhitespace set
 *          ∪ { 0x00A0, 0x2007, 0x202F }   (NBSP variants Java excludes)
 *          ∪ { 0xFEFF }                    (BOM)
 *
 * NOTE: 0x0A (LF) is included here but isHoconNewline takes priority in the
 * main loop — the caller must check isHoconNewline BEFORE isHoconWhitespace.
 * NOTE: Do NOT use regex /\s/ (misses 0x1C-0x1F) or stdlib unicode.IsSpace
 * (includes NEL 0x0085 which HOCON does not list). Hardcode the set.
 */
function isHoconWhitespace(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? -1
  // ASCII control whitespace: tab, LF, VT, FF, CR
  if (cp === 0x09 || cp === 0x0A || cp === 0x0B || cp === 0x0C || cp === 0x0D) return true
  // File/group/record/unit separators (0x1C-0x1F)
  if (cp >= 0x1C && cp <= 0x1F) return true
  // ASCII space, NBSP (0x00A0), BOM (0xFEFF) — fast path
  if (cp === 0x20 || cp === 0xA0 || cp === 0xFEFF) return true
  // Ogham space mark (Zs)
  if (cp === 0x1680) return true
  // En quad through hair space (Zs, 0x2000-0x200A)
  if (cp >= 0x2000 && cp <= 0x200A) return true
  // Line separator (Zl), paragraph separator (Zp), narrow no-break space (Zs),
  // medium mathematical space (Zs)
  if (cp === 0x2028 || cp === 0x2029 || cp === 0x202F || cp === 0x205F) return true
  // Ideographic space (Zs)
  if (cp === 0x3000) return true
  return false
}

/**
 * Returns true only for ASCII LF (0x0A), the sole HOCON newline character.
 * Per HOCON.md L182-184: "newline refers only and specifically to ASCII
 * newline 0x000A". Zl (0x2028) and Zp (0x2029) are whitespace, NOT newlines.
 * Must be checked BEFORE isHoconWhitespace in the main lexer loop.
 */
function isHoconNewline(ch: string): boolean {
  return ch === '\n'
}

const SINGLE_CHAR_TOKENS: Record<string, TokenKind> = {
  '{': 'lbrace',
  '}': 'rbrace',
  '[': 'lbracket',
  ']': 'rbracket',
  ',': 'comma',
  ':': 'colon',
}

class Lexer {
  private pos = 0
  private line = 1
  private col = 1
  private hadSpace = false
  // Accumulates literal whitespace chars consumed between tokens. Reset on every
  // token push. Used so the parser can preserve path-expression whitespace
  // (xx.hocon#42, E13) — e.g. tab vs space adjacent to dots in key paths.
  // Comment text is NOT accumulated; only the actual WS chars.
  private whitespaceBuffer = ''
  private tokens: Token[] = []

  constructor(private input: string) {
    if (input.charCodeAt(0) === 0xfeff) this.input = input.slice(1)
  }

  tokenize(): Token[] {
    while (this.pos < this.input.length) {
      const sl = this.line, sc = this.col
      const ch = this.peek()

      // Newline — must be checked before isHoconWhitespace because
      // isHoconWhitespace returns true for 0x0A (LF); if whitespace were
      // checked first, LF would be silently consumed and no newline token emitted.
      if (isHoconNewline(ch)) {
        this.advance()
        if (this.tokens[this.tokens.length - 1]?.kind !== 'newline') {
          this.push('newline', '\n', sl, sc)
        }
        continue
      }

      // Whitespace (not newline) — expanded to full HOCON_WS set per spec §Whitespace
      if (isHoconWhitespace(ch)) {
        this.whitespaceBuffer += ch
        this.advance(); this.hadSpace = true; continue
      }

      // Comments — set hadSpace but do NOT accumulate comment text into the
      // whitespace buffer (only literal WS chars participate in path-WS
      // preservation per E13).
      if (ch === '/' && this.peek(1) === '/') {
        while (this.pos < this.input.length && this.peek() !== '\n') this.advance()
        this.hadSpace = true; continue
      }
      if (ch === '#') {
        while (this.pos < this.input.length && this.peek() !== '\n') this.advance()
        this.hadSpace = true; continue
      }

      // Single-char punctuation
      if (ch in SINGLE_CHAR_TOKENS) { this.advance(); this.push(SINGLE_CHAR_TOKENS[ch] as TokenKind, ch, sl, sc); continue }

      // = and +=
      if (ch === '=') { this.advance(); this.push('equals', '=', sl, sc); continue }
      if (ch === '+' && this.peek(1) === '=') { this.advance(); this.advance(); this.push('plus_equals', '+=', sl, sc); continue }

      // Substitution ${...} or ${?...}
      if (ch === '$' && this.peek(1) === '{') {
        const start = this.pos
        this.advance(); this.advance() // consume '$' and '{'
        const payload = this.parseSubstBody(sl, sc)
        // The token's text is the source as written, for error messages; the
        // parser reads the path from the payload.
        this.pushSubst(payload, this.input.slice(start, this.pos), sl, sc)
        continue
      }

      // Triple-quoted string
      if (ch === '"' && this.peek(1) === '"' && this.peek(2) === '"') {
        this.advance(); this.advance(); this.advance()
        let value = ''
        let closed = false
        while (this.pos < this.input.length) {
          if (this.peek() === '"') {
            // Count consecutive quotes
            let quoteCount = 0
            while (this.pos < this.input.length && this.peek() === '"') {
              quoteCount++
              this.advance()
            }
            if (quoteCount >= 3) {
              // Last 3 quotes are the closing delimiter; extras are content
              for (let i = 0; i < quoteCount - 3; i++) value += '"'
              closed = true
              break
            }
            // Fewer than 3 quotes — they are content
            for (let i = 0; i < quoteCount; i++) value += '"'
            continue
          }
          value += this.advance()
        }
        if (!closed) {
          throw new ParseError('unterminated triple-quoted string', sl, sc)
        }
        this.push('triple_string', value, sl, sc, true)
        continue
      }

      // Quoted string
      if (ch === '"') {
        this.advance() // consume opening '"'
        const value = this.readQuotedStringBody(sl, sc)
        this.push('string', value, sl, sc, true)
        continue
      }

      // Unquoted string (stops at terminators and $).
      //
      // E8 amendment (xx.hocon#31 / xx.hocon@dd102e8): leading '-' (not
      // followed by a digit) is admitted as the start of an unquoted run —
      // L270 is read as "begin a JSON-number-shaped sequence", and per
      // RFC 8259 `-` alone is not a valid JSON number prefix. Digit-leading
      // runs are also a single unquoted token here; numeric coercion (incl.
      // leading-zero normalization `01` → `1`) happens at the value layer.
      // The path-element rules in parseSubstBody (segment start) and parseKey
      // (dotted segments) remain strict — they police path-element
      // composition, not value-position unquoted strings.
      if (isUnquotedStart(ch)) {
        const plusAllowedUntil = this.numberRunEnd(sl, sc)
        let value = ''
        while (this.pos < this.input.length && isUnquotedContinue(this.peek(), () => this.peek(1))) {
          if (this.peek() === '+' && this.pos >= plusAllowedUntil) throw reservedPlus(this.line, this.col)
          value += this.advance()
        }
        this.push('unquoted', value.trimEnd(), sl, sc)
        continue
      }

      throw new ParseError(`unexpected character: ${JSON.stringify(ch)}`, sl, sc)
    }

    this.tokens.push({ kind: 'eof', value: '', line: this.line, col: this.col, isQuoted: false, precedingSpace: false, precedingWhitespace: '' })
    return this.tokens
  }

  /**
   * S8.1 + E8 step 4: outside quotes, `+` is reserved except as the exponent
   * sign of a numeric literal (the Lightbend 1.4.6 behaviour). Where a token
   * starts like a number (a digit or `-`: Lightbend's `firstNumberChars`),
   * `pullNumber` takes the maximal `[0-9.eE+-]` run; when that run is a number
   * (`1e+5`, `-1.5e+3`), a `+` inside it is the exponent sign. A run that
   * contains `+` and is not a number is an error at its first `+` — this also
   * covers `1+= 2`, where the run swallows the `+` of `+=` in Lightbend. Returns the
   * input index up to which a `+` is allowed: the end of a number run, else
   * the token start, so the caller rejects every other `+` (`abc+1`, `1x+2`).
   */
  private numberRunEnd(line: number, col: number): number {
    const first = this.peek()
    if (!isDecimalDigit(first) && first !== '-') return this.pos
    let end = this.pos
    while (end < this.input.length && NUMBER_RUN_CHARS.includes(this.input[end]!)) end++
    const run = this.input.slice(this.pos, end)
    if (JAVA_NUMBER_RE.test(run)) return end
    const plus = run.indexOf('+')
    if (plus >= 0) throw reservedPlus(line, col + plus)
    return this.pos
  }

  private peek(offset = 0): string { return this.input[this.pos + offset] ?? '' }

  private advance(): string {
    const ch = this.input[this.pos++] ?? ''
    if (ch === '\n') { this.line++; this.col = 1 } else { this.col++ }
    return ch
  }

  private push(kind: TokenKind, value: string, l: number, c: number, isQuoted = false): void {
    this.tokens.push({ kind, value, line: l, col: c, isQuoted, precedingSpace: this.hadSpace, precedingWhitespace: this.whitespaceBuffer })
    this.hadSpace = false
    this.whitespaceBuffer = ''
  }

  private pushSubst(payload: SubstPayload, value: string, l: number, c: number): void {
    this.tokens.push({ kind: 'subst', value, line: l, col: c, isQuoted: false, precedingSpace: this.hadSpace, precedingWhitespace: this.whitespaceBuffer, subst: payload })
    this.hadSpace = false
    this.whitespaceBuffer = ''
  }

  /**
   * Read body of a quoted string. Opening `"` must already be consumed.
   * Returns decoded string. Throws ParseError on unterminated/invalid-escape.
   * openLine/openCol are the position of the opening `"` for error reporting.
   */
  private readQuotedStringBody(openLine: number, openCol: number): string {
    let value = ''
    while (this.pos < this.input.length && this.peek() !== '"') {
      if (this.peek() === '\n') throw new ParseError('unterminated string', openLine, openCol)
      // S1.2.4: JSON forbids a raw C0 control inside a quoted string, as
      // Lightbend does. LF is reported as unterminated above. Triple-quoted
      // and unquoted strings keep controls verbatim.
      const code = this.peek().charCodeAt(0)
      if (code < 0x20) {
        const hex = code.toString(16).padStart(4, '0')
        throw new ParseError(
          `unescaped control character U+${hex.toUpperCase()} in quoted string; use a backslash escape (\\u${hex})`,
          this.line,
          this.col,
        )
      }
      if (this.peek() === '\\') {
        const escCol = this.col
        this.advance() // consume '\'
        if (this.pos >= this.input.length) {
          throw new ParseError('unterminated string', openLine, openCol)
        }
        const esc = this.advance()
        switch (esc) {
          case 'n': value += '\n'; break
          case 't': value += '\t'; break
          case 'r': value += '\r'; break
          case '"': value += '"'; break
          case '\\': value += '\\'; break
          case '/': value += '/'; break
          case 'b': value += '\b'; break
          case 'f': value += '\f'; break
          case 'u': {
            if (this.pos + 4 > this.input.length) {
              throw new ParseError('invalid unicode escape', openLine, escCol)
            }
            const hex = this.input.slice(this.pos, this.pos + 4)
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              throw new ParseError('invalid unicode escape', openLine, escCol)
            }
            const code = parseInt(hex, 16)
            // Accept all \uXXXX escapes including surrogate code units (0xD800–0xDFFF).
            // TypeScript strings are sequences of UTF-16 code units (same as Java/Lightbend),
            // so surrogate code units are valid string contents — paired or lone.
            // This intentionally diverges from rs.hocon, which rejects surrogates because
            // Rust's `char` cannot represent them. See spec "Surrogate codepoint divergence" note.
            value += String.fromCharCode(code)
            for (let i = 0; i < 4; i++) this.advance()
            break
          }
          default:
            throw new ParseError(`unknown escape sequence: \\${esc}`, openLine, escCol)
        }
      } else {
        value += this.advance()
      }
    }
    if (this.pos >= this.input.length || this.peek() !== '"') {
      throw new ParseError('unterminated string', openLine, openCol)
    }
    this.advance() // consume closing '"'
    return value
  }

  /**
   * Parse the body of a `${...}` substitution (called after `${` has been consumed).
   * Implements Appendix A state machine from the cross-language spec.
   *
   * S13c extension: if the segment-collection loop encounters `[`, it delegates to
   * `parseListSuffix()` which consumes the literal `[]` and sets `listSuffix=true`.
   * ASCII space/tab before `[` is buffered in `pendingWs` and discarded (E7).
   */
  private parseSubstBody(startLine: number, startCol: number): SubstPayload {
    // Check for optional sigil
    let optional = false
    if (this.peek() === '?') {
      this.advance()
      optional = true
    }

    // Current segment accumulation state
    let curText = ''
    let curStarted = false
    let curLine = 0
    let curCol = 0

    // Whitespace not yet known to belong to the path. What follows the `${` and
    // what precedes the `}` or a `[]` suffix does not; any other, next to a dot
    // too, is part of the path element it touches, as in a key (E13,
    // resolution-model §1.3, xx.hocon#199).
    let pendingWs = ''
    const segments: Segment[] = []
    // Track last-seen dot position for trailing-dot error reporting
    let lastDot: [number, number] | null = null
    let listSuffix = false

    while (true) {
      if (this.pos >= this.input.length) {
        throw new ParseError('unterminated substitution', startLine, startCol)
      }
      const ch = this.peek()

      if (ch === '}') {
        this.advance()
        pendingWs = '' // trailing WS discarded
        break // goto END
      } else if (ch === '[') {
        // S13c: `[]` suffix arm — fires at segment boundary (before `}`).
        // `isUnquotedSubstChar` rejects `[` so mid-segment `[` never reaches here;
        // this arm only fires when we are between segments or after the path text.
        if (!curStarted) {
          // Either no segments at all (`${[]}`, `${ []}`) or a trailing dot just
          // consumed (`${X.[]}`, `${X . []}`). Both are syntax errors: the suffix
          // must follow a complete path segment. Convergent with go.hocon fix
          // (cross-impl spec extra-spec E7 / S13c §B integration).
          throw new ParseError('empty segment before \'[]\' suffix in substitution path', startLine, this.col)
        }
        // E7: only ASCII SPACE (0x20) or TAB (0x09) are allowed between the path
        // expression and `[`. Wider whitespace (NBSP, CR, Zs, BOM, …) is rejected
        // to keep the suffix tokenizer conservative per spec extra-spec-conventions.md
        // E7 ("narrow allow-list intentionally avoids semantic surprise"). General
        // subst-body inter-segment whitespace is still broader (S6 set); this
        // constraint only fires at the `[` arm.
        for (const w of pendingWs) {
          if (w !== ' ' && w !== '\t') {
            throw new ParseError(
              `only ASCII space or tab allowed between substitution path and '[]' suffix (got ${JSON.stringify(w)}, HOCON extra-spec E7)`,
              startLine, this.col
            )
          }
        }
        // Flush in-progress segment (mirrors the `}` flush path).
        segments.push({ text: curText, line: curLine, col: curCol })
        pendingWs = '' // E7-conformant pendingWs is intentionally discarded
        listSuffix = this.parseListSuffix(startLine)
        break // goto END (closing `}` is consumed next)
      } else if (ch === '"') {
        // QUOTED token
        const qLine = startLine // substitutions cannot span newlines, so same line
        const qCol = this.col
        if (curStarted || lastDot !== null) {
          curText += pendingWs
        }
        pendingWs = ''
        this.advance() // consume opening '"'
        const decoded = this.readQuotedStringBody(qLine, qCol)
        curText += decoded
        if (!curStarted) {
          if (lastDot === null) [curLine, curCol] = [qLine, qCol]
          curStarted = true
        }
      } else if (isUnquotedSubstChar(ch)) {
        // S8.6 (HOCON.md L270–276) also applies to unquoted path segments
        // inside ${...}: a segment beginning with '-' must be followed by a
        // digit. Gate on `!curStarted` so the check fires only at segment
        // start — a `-` that follows a quoted fragment in the same segment
        // (e.g. ${"a"-foo} resolving the key "a-foo" via quoted/unquoted
        // concat) is not policed, mirroring how the existing ${"a"x} flow
        // builds "ax". Digit-leading segments are not policed here either
        // (consistent with the value-position rule and ts.hocon's unquoted-
        // only token model — see docs/spec-compliance.md §S8.6).
        // Whitespace after a dot starts the segment, so a `-` behind it does not.
        const atStart = !curStarted && (lastDot === null || pendingWs === '')
        if (ch === '-' && atStart && !isDecimalDigit(this.peek(1))) {
          const after = this.peek(1) === '' ? 'EOF' : JSON.stringify(this.peek(1))
          throw new ParseError(
            `unquoted path segment cannot begin with '-' unless followed by a digit (got '-' then ${after}, HOCON.md L270-276)`,
            startLine, this.col
          )
        }
        // UNQUOTED token: read a run of unquoted chars
        const uCol = this.col
        if (curStarted || lastDot !== null) {
          curText += pendingWs
        }
        pendingWs = ''
        if (!curStarted) {
          // always same line as ${; no newlines allowed
          if (lastDot === null) [curLine, curCol] = [startLine, uCol]
          curStarted = true
        }
        while (this.pos < this.input.length && isUnquotedSubstChar(this.peek())) {
          if (this.peek() === '/' && this.peek(1) === '/') {
            // A comment starts here (S2.1), so nothing closes the substitution
            // (xx.hocon#200).
            throw new ParseError(
              "'//' starts a comment, which is not allowed inside ${...} (quote the path element to use '//' as text)",
              startLine, this.col
            )
          }
          curText += this.advance()
        }
      } else if (ch === '.') {
        // DOT: flush current segment (or error if not started)
        const dotCol = this.col
        if (!curStarted) {
          if (lastDot === null || pendingWs === '') {
            throw new ParseError('empty segment in path', startLine, dotCol)
          }
          // Only whitespace between two dots: an element of its own.
        }
        curText += pendingWs
        pendingWs = ''
        segments.push({ text: curText, line: curLine, col: curCol })
        curText = ''
        curStarted = false
        // The next element starts right after the dot, whitespace included.
        curLine = startLine
        curCol = dotCol + 1
        lastDot = [startLine, dotCol]
        this.advance()
      } else if (isHoconNewline(ch)) {
        // LF inside ${...} is an error: substitutions cannot span newlines
        throw new ParseError('unterminated substitution', startLine, startCol)
      } else if (isHoconWhitespace(ch)) {
        // Non-newline HOCON whitespace (incl. NBSP, Zs/Zl/Zp, vtab, FS-US, BOM):
        // buffer into pendingWs; col advances in this.advance() per §F.
        // CR is whitespace, not newline — it is buffered here, not an error.
        pendingWs += ch
        this.advance()
      } else {
        throw new ParseError(`unexpected character in substitution path: ${JSON.stringify(ch)}`, startLine, this.col)
      }
    }

    // END validation (only reached via `}` break; `[` break guarantees curStarted flush)
    if (!listSuffix) {
      if (curStarted) {
        segments.push({ text: curText, line: curLine, col: curCol })
      } else if (segments.length === 0) {
        // ${}
        throw new ParseError('empty substitution path', startLine, startCol)
      } else {
        // trailing dot: ${foo.} — report at the offending dot position
        const [errLine, errCol] = lastDot ?? [startLine, startCol]
        throw new ParseError('empty segment in path', errLine, errCol)
      }
    }

    return { segments, optional, listSuffix }
  }

  /**
   * Consume the literal `[]` suffix inside a substitution body.
   * Called after the `[` has been detected (but not yet consumed).
   * Requires the next character to be `[`, then exactly `]`, then `}`.
   * Whitespace inside `[]` is not permitted (per spec Decision §1).
   * Returns true (always — only called when listSuffix path is taken).
   */
  private parseListSuffix(startLine: number): boolean {
    // consume `[`
    this.advance()
    const afterBracket = this.peek()
    if (afterBracket !== ']') {
      const desc = afterBracket === '' ? 'EOF' : JSON.stringify(afterBracket)
      throw new ParseError(
        `expected ']' after '[' in substitution list suffix (got ${desc})`,
        startLine, this.col
      )
    }
    // consume `]`
    this.advance()
    // After `[]`, the only legal next character is `}` (closing the substitution).
    // Verify and consume it here — the caller's segment-collection loop has
    // already broken via `break`, so `}` is no longer reached by the outer arm.
    if (this.peek() !== '}') {
      const desc = this.peek() === '' ? 'EOF' : JSON.stringify(this.peek())
      throw new ParseError(
        `expected '}' after '[]' in substitution list suffix (got ${desc})`,
        startLine, this.col
      )
    }
    this.advance() // consume `}`
    return true
  }
}

export function tokenize(input: string): Token[] {
  return new Lexer(input).tokenize()
}

/**
 * Returns true if `ch` is a valid unquoted character inside a `${...}` body.
 * Forbidden: whitespace (full HOCON_WS set), `"`, `\`, structural chars,
 * operators, sigils.
 */
function isUnquotedSubstChar(ch: string): boolean {
  if (ch === '' || isHoconWhitespace(ch)) return false
  if ('"\\'.includes(ch)) return false
  if ('{}[]'.includes(ch)) return false
  if (':=,+#`^?!@*&$.'.includes(ch)) return false
  return true
}

function isDecimalDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9'
}

const NUMBER_RUN_CHARS = '0123456789.eE+-'

/**
 * The `[0-9.eE+-]` runs, starting with a digit or `-`, that convert to a
 * number: what Long.parseLong / Double.parseDouble accept, less a run that
 * starts with `-.`, which Lightbend 1.4.10 (lightbend/config#861) no longer
 * converts — like a `.` run, it stays text, and with a `+` it is an error
 * (`-.5e+3`, xx.hocon#140). The integer and fraction digits are separate
 * groups so the match stays linear on a long digit run (`\d+\.?\d*`
 * backtracks quadratically).
 */
const JAVA_NUMBER_RE = /^(?:-?\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

function reservedPlus(line: number, col: number): ParseError {
  return new ParseError(`reserved character '+' is not allowed outside quotes (quote the value)`, line, col)
}

/**
 * Forbidden characters for unquoted strings per S8.1 (HOCON.md L245-247):
 * `$ " { } [ ] : = , + # ` ^ ? ! @ * & \`. Note `(` and `)` are deliberately
 * NOT members (xx.hocon#34). `+` is handled in two places: `isUnquotedStart`
 * lists it outright (an unquoted string may not begin with `+`), and
 * `isUnquotedContinue` stops at the `+=` operator; any other `+` inside a token
 * is rejected by the tokenizer unless it is the exponent sign of a number run
 * (see `numberRunEnd`).
 * Backtick is a full member of the set (xx.hocon#68) — it is only ordinary
 * content inside a quoted string, which never reaches these predicates.
 */
function isUnquotedStart(ch: string): boolean {
  if (ch === '' || isHoconWhitespace(ch)) return false
  if ('{}[],:=+#"$?!@*&^`\\'.includes(ch)) return false
  return true
}

function isUnquotedContinue(ch: string, nextFn: () => string): boolean {
  if (ch === '' || isHoconWhitespace(ch)) return false
  if ('{}[],:=#"$?!@*&^`\\'.includes(ch)) return false
  if (ch === '+' && nextFn() === '=') return false
  if (ch === '/' && nextFn() === '/') return false
  return true
}
