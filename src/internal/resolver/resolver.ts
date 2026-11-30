/**
 * The resolver's interface to the rest of the library.
 *
 * Phase 1, {@link buildTree} / {@link buildTreeAsync}, turns an AST into a
 * model tree that keeps every assignment (includes expanded). Phase 2,
 * {@link resolveTree}, resolves it and returns public values. Between the two,
 * a tree is opaque to callers: `Config` combines trees with
 * {@link withFallbackTree} and looks into one only through
 * {@link pendingView}, where every value that is not resolved yet is a
 * {@link Placeholder}.
 *
 * The algorithm is xx.hocon `docs/resolution-model.md`; see the module
 * comments for which section lives where.
 */

import type { HoconValue } from '../../value.js'
import type { AstNode } from '../parser/ast.js'
import { Placeholder, pendingView, postOrder, sameMarks, toHocon, treeFromHocon, valContainsPlaceholders } from './convert.js'
import { IncludeLoader } from './include-loader.js'
import { fallback } from './merge.js'
import { buildDocument, runAsync, runSync } from './structure-builder.js'
import { SubstitutionResolver } from './substitution-resolver.js'
import type { ResolveOptions } from './types.js'
import { NestingError, Obj, ValueSizeError, freeze, isResolved, valueContainerLimit } from './values.js'

export type { ResolveOptions } from './types.js'
export { Placeholder, pendingView, postOrder, probe, sameMarks, valContainsPlaceholders } from './convert.js'

/** An unresolved document, opaque outside this package. */
export type Tree = Obj

type HoconObject = HoconValue & { kind: 'object' }

function loader(opts: ResolveOptions): IncludeLoader {
  const l = new IncludeLoader(opts)
  l.onBuild = buildTree
  l.onBuildAsync = buildTreeAsync
  return l
}

/**
 * Phase 1: the document's tree, substitutions unresolved, includes expanded
 * (each included file is built with its own options).
 */
export function buildTree(ast: AstNode, opts: ResolveOptions): Tree {
  const l = loader(opts)
  const tree = runSync(buildDocument(ast), (r) => l.request(r))
  freeze(tree) // the tree never changes again (§10.2)
  return tree
}

/** {@link buildTree}, loading includes asynchronously (via `opts.readFile`). */
export async function buildTreeAsync(ast: AstNode, opts: ResolveOptions): Promise<Tree> {
  const l = loader(opts)
  const tree = await runAsync(buildDocument(ast), (r) => l.requestAsync(r))
  freeze(tree)
  return tree
}

/**
 * Phase 2: the resolved document. `opts.useSystemEnvironment` controls the
 * environment lookup (§7.2 step 3) and `opts.allowUnresolved` whether an
 * undefined required substitution stays in place (§8.2); under it the result
 * may hold {@link Placeholder} values.
 */
export function resolveTree(tree: Tree, opts: ResolveOptions): HoconObject {
  return named(opts.originDescription, () => toHocon(new SubstitutionResolver(tree, opts).resolve(), 0, { maxReturned: valueContainerLimit() }) as HoconObject)
}

/** `fn()`, with the origin description on a nesting- or size-bound error (as on every other resolve error). */
function named<T>(origin: string | undefined, fn: () => T): T {
  try {
    return fn()
  } catch (e) {
    if (e instanceof NestingError || e instanceof ValueSizeError) throw e.withOrigin(origin)
    throw e
  }
}

/** The {@link pendingView} of a parsed tree, a nesting-bound error naming `origin`. */
export function pendingOf(tree: Tree, origin: string | undefined): HoconObject {
  return named(origin, () => pendingView(tree))
}

/**
 * Phase 2 for `resolveWith`: the receiver resolved with the source as its
 * fallback for lookups (the caller keeps only the receiver's keys). The §10.3
 * weight budget counts the receiver's values plus the source's, each as its
 * own root, not the merged lookup tree's.
 */
export function resolveWithTree(receiver: Tree, source: Tree, opts: ResolveOptions, shape: HoconObject): HoconObject {
  const merged = withFallbackTree(receiver, source)
  return named(opts.originDescription, () => toHocon(new SubstitutionResolver(merged, opts, [receiver, source]).resolve(), 0, { shape, maxReturned: valueContainerLimit() }) as HoconObject)
}

/** Both phases, as the default `parse` does. */
export function resolve(ast: AstNode, opts: ResolveOptions): HoconObject {
  return resolveTree(buildTree(ast, opts), { ...opts, useSystemEnvironment: true, allowUnresolved: false })
}

/** {@link resolve} with includes loaded asynchronously. */
export async function resolveAsync(ast: AstNode, opts: ResolveOptions): Promise<HoconObject> {
  const tree = await buildTreeAsync(ast, opts)
  return resolveTree(tree, { ...opts, useSystemEnvironment: true, allowUnresolved: false })
}

/** Whether the tree still needs resolving. */
export function containsPlaceholders(tree: Tree): boolean {
  return !isResolved(tree)
}

/**
 * §8.3 `withFallback`: the receiver's root on top of the fallback's, by the
 * §2.1 rules, with the receiver's keys first at every merged level.
 */
export function withFallbackTree(receiver: Tree, fallbackTree: Tree): Tree {
  const top = fallback([receiver], [fallbackTree], false, true)[0] as Obj
  freeze(top)
  return top
}

/** A resolved object as a tree (for `withFallback` / `resolveWith`). */
export function treeFromValue(value: HoconObject): Tree {
  const tree = treeFromHocon(value)
  freeze(tree)
  return tree
}

/**
 * The resolved part of an unresolved tree: {@link pendingView} without its
 * placeholders (an object keeps its resolved fields).
 */
export function partialRoot(tree: Tree): HoconObject {
  return stripPlaceholders(pendingView(tree)).stripped
}

/**
 * The keys a tree defines, for `resolveWith` (E12 decision 9). A key whose top
 * assignment is an object is walked into (adjacent object assignments are
 * already one merged object); any other key is a null, which keeps its whole
 * resolved value: a field whose top is an object keeps only the keys written
 * in it, and a field whose top is a substitution keeps everything the
 * substitution brings in.
 */
export function treeKeyShape(tree: Tree): HoconObject {
  return postOrder<Obj, HoconObject>(
    tree,
    (o) => [...o.fields.values()].map((s) => s.stack[0]).filter((top): top is Obj => top instanceof Obj),
    (o, kids) => {
      const fields = new Map<string, HoconValue>()
      let i = 0
      for (const [k, s] of o.fields) {
        fields.set(k, s.stack[0] instanceof Obj ? kids[i++]! : { kind: 'scalar', raw: '', valueType: 'null' })
      }
      return { kind: 'object', fields }
    },
  )
}

/**
 * `v` without its unresolved values, and whether it had any. An object keeps
 * its resolved fields; any other value holding a placeholder anywhere is
 * dropped whole.
 */
export function stripPlaceholders(v: HoconObject): { stripped: HoconObject; hadPlaceholders: boolean } {
  // Iterative (see postOrder): an object field is stripped through its own
  // result; any other value holding a placeholder anywhere is dropped whole.
  // An object shared between places (toHocon shares what the resolver
  // shares) is stripped once, and its result shared too.
  type Stripped = { readonly stripped: HoconObject; readonly hadPlaceholders: boolean }
  type Node = { readonly o: HoconObject; hit?: Stripped }
  const memo = new Map<HoconObject, Stripped>()
  return postOrder<Node, Stripped>(
    { o: v },
    (node) => {
      const hit = memo.get(node.o)
      if (hit !== undefined) {
        node.hit = hit
        return undefined
      }
      return [...node.o.fields.values()]
        .filter((x): x is HoconObject => !(x instanceof Placeholder) && x.kind === 'object')
        .map((o) => ({ o }))
    },
    (node, kids) => {
      if (node.hit !== undefined) return node.hit
      const o = node.o
      const fields = new Map<string, HoconValue>()
      let had = false
      let i = 0
      for (const [k, val] of o.fields) {
        if (!(val instanceof Placeholder) && val.kind === 'object') {
          const inner = kids[i++]!
          fields.set(k, inner.hadPlaceholders ? inner.stripped : val)
          had ||= inner.hadPlaceholders
        } else if (!valContainsPlaceholders(val)) {
          fields.set(k, val)
        } else {
          had = true
        }
      }
      // An object with nothing to strip is returned as it is (and stays shared).
      const result = { stripped: had ? sameMarks(o, { kind: 'object', fields }) : o, hadPlaceholders: had }
      memo.set(o, result)
      return result
    },
  )
}
