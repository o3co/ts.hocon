/**
 * Phase 1: AST -> model tree, with every assignment kept on its key's stack.
 *
 * xx.hocon `docs/resolution-model.md` §1.4 (consolidation), §2.2 (where
 * `fallback` is called), §2.3 (parse errors) and §7.1 (include
 * relativization). Nothing here resolves a substitution: the tree holds the
 * whole history of every field, and the resolver decides what is looked at.
 *
 * The builder is one generator for the sync and the async parse alike: it
 * yields each `include` as an {@link IncludeRequest} and receives the included
 * tree back. {@link runSync} and {@link runAsync} answer the requests with the
 * include loader's sync or async reads; nothing else differs.
 */

import { ParseError, ResolveError } from '../../errors.js'
import type { AstField, AstNode, IncludeQualifier } from '../parser/ast.js'
import { consolidate, fallbackInto, mergeIncluded } from './merge.js'
import { Concat, Lst, Obj, type Path, Scalar, Slot, Subst, type Val, isResolved } from './values.js'

type AstObject = Extract<AstNode, { kind: 'object' }>
type AstInclude = Extract<AstNode, { kind: 'include' }>

/** An `include` the builder needs loaded: the included document's root, built on its own. */
export type IncludeRequest = { readonly qualifier: IncludeQualifier; readonly path: string; readonly required: boolean }

/** A build step: yields include requests, receives the included roots. */
export type Build<T> = Generator<IncludeRequest, T, Obj>

/** Drive a build, loading each include synchronously. */
export function runSync<T>(g: Build<T>, load: (r: IncludeRequest) => Obj): T {
  let step = g.next()
  while (!step.done) step = g.next(load(step.value))
  return step.value
}

/** Drive a build, loading each include asynchronously. */
export async function runAsync<T>(g: Build<T>, load: (r: IncludeRequest) => Promise<Obj>): Promise<T> {
  let step = g.next()
  while (!step.done) step = g.next(await load(step.value))
  return step.value
}

/**
 * The root object of one document (an included file is built on its own,
 * from its own root). The tree is not frozen yet.
 */
export function* buildDocument(ast: AstNode): Build<Obj> {
  if (ast.kind !== 'object') throw new ResolveError('root AST must be an object', '', ast.pos.line, ast.pos.col)
  return yield* body(ast, [], 0)
}

// `depth` counts the lists the parser is inside; the value of a `+=` counts as
// one (§2.3, Lightbend ConfigParser.java:275 `arrayCount`).

function* body(ast: AstObject, path: Path, depth: number): Build<Obj> {
  const obj = new Obj(undefined, false, false)
  for (const fld of ast.fields) yield* applyField(obj, fld, path, depth)
  return obj
}

function* applyField(obj: Obj, field: AstField, path: Path, depth: number): Build<void> {
  // The parser gives an include a field with no key.
  if (field.value.kind === 'include') {
    yield* include(obj, field.value, path, depth)
    return
  }
  const keys = field.key
  const full = [...path, ...keys]
  let v: Val
  if (field.append) {
    if (depth > 0) {
      // §2.3 [LB ConfigParser.java:262-276]
      throw new ParseError(
        "'+=' is not supported inside a list value (Lightbend: += does not work nested inside a list)",
        field.pos.line,
        field.pos.col,
      )
    }
    // §2.2: `k += v` is `k = ${?k} [v]`, with k's full path in this file.
    const item = yield* value(field.value, full, depth + 1)
    v = new Concat(
      [new Subst(full, true, 0, false, field.pos.line, field.pos.col), new Lst([item])],
      full,
      field.pos.line,
      field.pos.col,
    )
  } else {
    v = yield* value(field.value, full, depth)
  }
  put(obj, keys, v, path)
}

function* include(obj: Obj, inc: AstInclude, path: Path, depth: number): Build<void> {
  let included: Obj = yield { qualifier: inc.qualifier, path: inc.path, required: inc.required }
  if (depth > 0 && !isResolved(included)) {
    // §2.3 [LB ConfigParser.java:211-214]
    throw new ParseError('an include with substitutions is not supported inside a list value', inc.pos.line, inc.pos.col)
  }
  if (path.length > 0) included = relativize(included, path)
  mergeIncluded(obj, included, path)
}

function* value(ast: AstNode, path: Path, depth: number): Build<Val> {
  switch (ast.kind) {
    case 'scalar':
      // A parser-inserted separator is unquoted whitespace (§1.3 rule 3).
      return new Scalar(ast.raw, ast.valueType, ast.quoted === true)
    case 'array': {
      const items: Val[] = []
      for (const i of ast.items) items.push(yield* value(i, path, depth + 1))
      return new Lst(items)
    }
    case 'object':
      return yield* body(ast, path, depth)
    case 'subst':
      return new Subst(
        ast.segments.map((seg) => seg.text),
        ast.optional,
        0,
        ast.listSuffix,
        ast.pos.line,
        ast.pos.col,
      )
    case 'concat':
      return yield* concat(ast, path, depth)
    case 'include':
      throw new ResolveError('internal: an include is not a value', '', ast.pos.line, ast.pos.col)
  }
}

/**
 * §1.4: whitespace between two pieces is kept only when neither neighbour is
 * an object or a list; adjacent pieces that are neither a substitution nor a
 * concatenation are joined now.
 */
function* concat(ast: Extract<AstNode, { kind: 'concat' }>, path: Path, depth: number): Build<Val> {
  const pieces: Val[] = []
  const nodes = ast.nodes
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!
    if (node.kind === 'scalar' && node._separator) {
      const nxt = nodes[i + 1]
      const prev = pieces[pieces.length - 1]
      if (prev instanceof Obj || prev instanceof Lst || nxt?.kind === 'object' || nxt?.kind === 'array') continue
    }
    pieces.push(yield* value(node, path, depth))
  }
  // A separator is dropped only between two other pieces, so at least two remain.
  const joined = consolidate(pieces, true, ast.pos.line, ast.pos.col)
  if (joined.length === 1) return joined[0]!
  return new Concat(joined, path, ast.pos.line, ast.pos.col)
}

/**
 * §2.2: `a.b.c = v` is `a = {b: {c: v}}`; a repeated key stacks the new value
 * on top with `fallback`.
 */
function put(obj: Obj, keys: readonly string[], v: Val, path: Path): void {
  const k = keys[0]!
  for (let j = keys.length - 1; j > 0; j--) {
    v = new Obj(new Map([[keys[j]!, new Slot(keys[j]!, [v], [...path, ...keys.slice(0, j + 1)])]]), false, false)
  }
  const existing = obj.fields.get(k)
  if (existing !== undefined) fallbackInto(existing, [v])
  else obj.fields.set(k, new Slot(k, [v], [...path, k]))
}

/**
 * §7.1: an included file mounted at `prefix`. Every substitution path gets
 * the prefix (and remembers its length, for the original-path lookup of §7.2);
 * slot and concatenation paths move under the prefix.
 */
export function relativize(v: Obj, prefix: Path): Obj {
  return relativizeValue(v, prefix) as Obj
}

function relativizeValue(v: Val, prefix: Path): Val {
  if (v instanceof Subst) {
    return new Subst([...prefix, ...v.path], v.optional, v.prefixLen + prefix.length, v.listSuffix, v.line, v.col)
  }
  if (v instanceof Concat) {
    return new Concat(
      v.pieces.map((p) => relativizeValue(p, prefix)),
      [...prefix, ...v.fpath],
      v.line,
      v.col,
    )
  }
  if (v instanceof Lst) return new Lst(v.items.map((i) => relativizeValue(i, prefix)))
  if (v instanceof Obj) {
    const fields = new Map<string, Slot>()
    for (const [k, s] of v.fields) {
      fields.set(k, new Slot(k, s.stack.map((x) => relativizeValue(x, prefix)), [...prefix, ...s.path]))
    }
    return new Obj(fields, v.flag, false)
  }
  return v
}
