import type { HoconValue } from '../../value.js'
import type { AstNode } from '../parser/ast.js'
import { StructureBuilder } from './structure-builder.js'
import { SubstitutionResolver } from './substitution-resolver.js'
import { checkValueSize } from './value-size.js'
import {
  type ResolveOptions,
  type ResObj,
  isSubst,
  isConcat,
  isResObj,
  makeResObj,
} from './types.js'

export type { ResolveOptions } from './types.js'

/**
 * buildTree — phase 1. Builds a ResObj tree from AST with substitution/concat
 * placeholders left unresolved. Includes are fully expanded. Phase 2
 * (resolveTree) replaces the placeholders.
 */
export function buildTree(ast: AstNode, opts: ResolveOptions): ResObj {
  return new StructureBuilder(opts).build(ast)
}

/** buildTree, loading includes asynchronously (via opts.readFile). */
export function buildTreeAsync(ast: AstNode, opts: ResolveOptions): Promise<ResObj> {
  return new StructureBuilder(opts).buildAsync(ast)
}

/**
 * resolveTree — phase 2. Replaces substitution and concat placeholders in a
 * ResObj tree produced by buildTree (or merged via mergeUnresolved). Returns a
 * fully-resolved HoconValue.
 *
 * opts.useSystemEnvironment controls env var fallback (false = no env lookup).
 * opts.allowUnresolved controls whether unresolved substitutions throw or are
 * left in place (default false = throw).
 */
export function resolveTree(tree: ResObj, opts: ResolveOptions): HoconValue {
  return new SubstitutionResolver(tree, opts).resolve()
}

/**
 * containsPlaceholders — returns true if the ResObj tree contains any
 * unresolved SubstPlaceholder or ConcatPlaceholder.
 * Used by Config.isResolved (added in T5).
 */
export function containsPlaceholders(tree: ResObj): boolean {
  for (const val of tree.fields.values()) {
    if (valContainsPlaceholders(val)) return true
  }
  return false
}

/**
 * `seen`, when given, remembers the answer for each list and object checked,
 * so a value the resolver shares is checked once, not once per place
 * (ts.hocon#250: a chain of lists that each hold the previous one twice was
 * checked 2^n times).
 */
export function valContainsPlaceholders(v: unknown, seen?: Map<HoconValue, boolean>): boolean {
  const rv = v as import('./types.js').ResolverValue
  if (isSubst(rv) || isConcat(rv)) return true
  if (isResObj(rv)) return containsPlaceholders(rv)
  const hv = v as HoconValue
  if (hv?.kind !== 'array' && hv?.kind !== 'object') return false
  const known = seen?.get(hv)
  if (known !== undefined) return known
  let found = false
  if (hv.kind === 'array') {
    found = hv.items.some((item) => valContainsPlaceholders(item, seen))
  } else {
    // An object inside an array is a HoconValue, not a ResObj.
    for (const field of hv.fields.values()) {
      if (valContainsPlaceholders(field, seen)) {
        found = true
        break
      }
    }
  }
  seen?.set(hv, found)
  return found
}

/**
 * buildPartialHoconFromResObj — extract resolved (non-placeholder) fields from
 * a ResObj into a plain HoconValue object. Placeholder-valued fields are omitted
 * from the partial result; Config.lookupNode will return undefined for them,
 * which triggers NotResolvedError in requireScalar (T7).
 */
export function buildPartialHoconFromResObj(tree: ResObj): HoconValue & { kind: 'object' } {
  const fields = new Map<string, HoconValue>()
  for (const [k, v] of tree.fields) {
    if (!isSubst(v) && !isConcat(v)) {
      if (isResObj(v)) {
        fields.set(k, buildPartialHoconFromResObj(v))
      } else {
        // T1: also omit fields whose HoconValue (e.g. array) contains placeholder
        // elements — otherwise getList would silently return undefined for those
        // elements instead of throwing NotResolvedError (array placeholder leak).
        if (!valContainsPlaceholders(v)) {
          fields.set(k, partialValue(v as HoconValue))
        }
        // Fields with array-contained placeholders are omitted so lookupNode returns
        // undefined → getters throw NotResolvedError.
      }
    }
    // Placeholder fields are intentionally omitted so lookupNode returns undefined.
  }
  return { kind: 'object', fields }
}

/**
 * A placeholder-free value from a ResObj tree as a HoconValue. An array keeps
 * its object elements as ResObj (phase 1 builds them that way), so convert
 * them, through nested arrays too; returning the array as is made every object
 * element read as undefined.
 */
function partialValue(v: HoconValue | ResObj): HoconValue {
  if (isResObj(v)) return buildPartialHoconFromResObj(v)
  if (v.kind === 'array') return { kind: 'array', items: v.items.map((item) => partialValue(item)) }
  return v
}

/**
 * hoconValueToResObj — converts a fully-resolved HoconValue object into a ResObj.
 * Used by withFallback to obtain a uniform ResObj for mergeUnresolved even when
 * the input was parsed via the fused (resolved) path.
 */
export function hoconValueToResObj(value: HoconValue & { kind: 'object' }): ResObj {
  const obj = makeResObj()
  for (const [k, v] of value.fields) {
    if (v.kind === 'object') {
      obj.fields.set(k, hoconValueToResObj(v))
    } else {
      obj.fields.set(k, v)
    }
  }
  return obj
}

/**
 * resolve — fused phase 1 + phase 2 (existing behaviour, backward compat).
 * Equivalent to buildTree followed by resolveTree with useSystemEnvironment=true.
 */
export function resolve(ast: AstNode, opts: ResolveOptions): HoconValue {
  const tree = buildTree(ast, opts)
  const value = resolveTree(tree, { ...opts, useSystemEnvironment: true, allowUnresolved: false })
  checkValueSize(value, opts.originDescription)
  return value
}

/**
 * resolveAsync — async fused phase 1 + phase 2 (existing behaviour).
 */
export async function resolveAsync(
  ast: AstNode,
  opts: ResolveOptions,
): Promise<HoconValue> {
  const root = await buildTreeAsync(ast, opts)
  const value = resolveTree(root, { ...opts, useSystemEnvironment: true, allowUnresolved: false })
  checkValueSize(value, opts.originDescription)
  return value
}
