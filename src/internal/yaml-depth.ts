// The nesting of YAML text, measured before the yaml library composes it (the
// library composes and converts recursively). See yamlNesting.

import YAML from 'yaml'

/**
 * How deep the collections of YAML text nest once composed and converted: the
 * deepest chain of mappings and sequences, the root included, where an alias
 * (or a `<<` merge of one) counts as deep as the node its anchor names, since
 * converting it copies that node. Every document of a stream is measured.
 *
 * It reads the library's concrete syntax tree and walks it without recursion,
 * so it runs before the library's recursive compose. It never counts less than
 * the composed depth:
 * - each block mapping, block sequence and flow collection is one collection;
 * - a pair inside a flow sequence (`[k: v]`, `[? k : v]`), and an item of a
 *   `!!pairs` / `!!omap` sequence that is not already a mapping, is one more
 *   (a single-pair mapping), however the tag is spelled (a `%TAG` handle, a
 *   verbatim `!<…>`, an escaped suffix); a tag it cannot resolve counts as
 *   one of them;
 * - an alias counts as deep as its anchor's latest declaration, and as the
 *   deepest node so far when that is not known. An alias inside its own
 *   anchor's node (a cycle) adds nothing here: converting it shares the node
 *   rather than copying it, and the value bound reports the cycle afterwards.
 */
export function yamlNesting(text: string): number {
  type Tok = YAML.CST.Token | YAML.CST.SourceToken
  // Work in document order: a token to walk, a collection's (or a synthetic
  // pair's) start or end, or the end of an item (where a property left over,
  // `- &x` with no value, belongs to an empty node).
  type Todo = { readonly tok: Tok } | { readonly pair: true } | { readonly close: true } | { readonly itemEnd: true }
  type Open = { max: number; readonly decls: number[] }
  let nextDecl = 0
  const latest = new Map<string, number>() // an anchor name -> its latest declaration
  const heights = new Map<number, number>() // a declaration -> its node's height, once complete
  const openDecls = new Set<number>() // declarations whose node is still open
  let props: string[] = [] // anchors waiting for the next node
  let pairsTag = false // a `!!pairs` / `!!omap` tag waiting for the next node
  let deepest = 0 // the deepest complete node so far
  let result = 0
  const open: Open[] = []
  /** The waiting anchors, declared now (a later declaration of a name supersedes). */
  const declare = (): number[] => {
    const ids = props.map((name) => {
      const id = nextDecl++
      latest.set(name, id)
      return id
    })
    props = []
    pairsTag = false
    return ids
  }
  const finish = (decls: readonly number[], h: number): void => {
    for (const id of decls) {
      heights.set(id, h)
      openDecls.delete(id)
    }
    if (h > deepest) deepest = h
    const top = open[open.length - 1]
    if (top === undefined) result = Math.max(result, h)
    else top.max = Math.max(top.max, h)
  }
  const leaf = (h: number): void => finish(declare(), h)
  // %TAG handles: a document's directives apply to that document only.
  const DEFAULT_HANDLES: ReadonlyArray<readonly [string, string]> = [['!', '!'], ['!!', 'tag:yaml.org,2002:']]
  let handles = new Map(DEFAULT_HANDLES)
  const PAIRS = new Set(['tag:yaml.org,2002:pairs', 'tag:yaml.org,2002:omap'])
  /** Whether a tag names a !!pairs / !!omap (or cannot be resolved, so might). */
  const pairsTagged = (source: string): boolean => {
    try {
      const verbatim = /^!<(.*)>$/.exec(source)
      if (verbatim) return PAIRS.has(decodeURIComponent(verbatim[1]!))
      const m = /^(![\w-]*!|!)(.*)$/.exec(source)
      const prefix = m === null ? undefined : handles.get(m[1]!)
      if (m === null || prefix === undefined) return true
      return PAIRS.has(prefix + decodeURIComponent(m[2]!))
    } catch {
      return true // a malformed escape
    }
  }

  const todo: Todo[] = []
  for (const top of new YAML.Parser().parse(text)) {
    if (top.type === 'directive') {
      const tag = /^%TAG\s+(\S+)\s+(\S+)/.exec(top.source)
      if (tag) handles.set(tag[1]!, tag[2]!)
      continue
    }
    todo.push({ tok: top })
    while (todo.length > 0) {
      const x = todo.pop()!
      if ('pair' in x) {
        open.push({ max: 0, decls: [] }) // a single-pair mapping, ended by the next close
        continue
      }
      if ('close' in x) {
        const o = open.pop()!
        finish(o.decls, 1 + o.max)
        continue
      }
      if ('itemEnd' in x) {
        if (props.length > 0) leaf(0) // an empty node keeps its anchor
        continue
      }
      const t = x.tok
      const later: Todo[] = []
      const tok = (u: Tok): void => {
        later.push({ tok: u })
      }
      switch (t.type) {
        case 'anchor':
          props.push(t.source.slice(1))
          break
        case 'tag':
          if (pairsTagged(t.source)) pairsTag = true
          break
        case 'alias': {
          const id = latest.get(t.source.slice(1))
          leaf(id === undefined ? deepest : openDecls.has(id) ? 0 : (heights.get(id) ?? deepest))
          break
        }
        case 'scalar':
        case 'single-quoted-scalar':
        case 'double-quoted-scalar':
        case 'block-scalar': // its anchor, if any, comes before it, in the item
          leaf(0)
          break
        case 'document':
          t.start.forEach(tok)
          if (t.value) tok(t.value)
          later.push({ itemEnd: true })
          break
        case 'block-map':
        case 'block-seq':
        case 'flow-collection': {
          const pairsItems = pairsTag && t.type !== 'block-map'
          const decls = declare()
          for (const id of decls) openDecls.add(id)
          open.push({ max: 0, decls })
          const flowSeq = t.type === 'flow-collection' && t.start.source === '['
          if (t.type === 'flow-collection') tok(t.start)
          for (const it of t.items) {
            const isMap = (v: Tok | undefined): boolean =>
              v !== undefined && (v.type === 'block-map' || (v.type === 'flow-collection' && v.start.source === '{'))
            const implicitPair =
              flowSeq &&
              (it.start.some((u) => u.type === 'explicit-key-ind') || (it.sep ?? []).some((u) => u.type === 'map-value-ind'))
            const pair = implicitPair || (pairsItems && !isMap(it.value as Tok | undefined))
            if (pair) later.push({ pair: true })
            it.start.forEach(tok)
            if (it.key) tok(it.key)
            if (it.sep) it.sep.forEach(tok)
            if (it.value) tok(it.value)
            later.push({ itemEnd: true })
            if (pair) later.push({ close: true })
          }
          later.push({ close: true })
          break
        }
        default:
          break
      }
      for (let i = later.length - 1; i >= 0; i--) todo.push(later[i]!)
    }
    if (top.type === 'document') handles = new Map(DEFAULT_HANDLES)
  }
  return result
}
