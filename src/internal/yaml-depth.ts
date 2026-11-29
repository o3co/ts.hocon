// The nesting of YAML text, measured before the yaml library composes it (the
// library composes and converts recursively). See yamlNesting.

import YAML from 'yaml'

/**
 * How deep the collections of YAML text nest once composed and converted: the
 * deepest chain of mappings and sequences, the root included, where an alias
 * (or a `<<` merge of one) counts as deep as the node its anchor names, since
 * converting it copies that node. Every document of a stream is measured.
 *
 * It reads the library's concrete syntax tree, which the library builds
 * without recursion, and walks it without recursion, so it can run before
 * anything recurses. It never counts less than the composed depth: each block
 * mapping, block sequence and flow collection of the syntax tree is one
 * collection of the composed document, and an alias whose anchor is not
 * known yet counts as deep as the deepest node so far (one still open, a
 * recursive alias, counts as unbounded).
 */
export function yamlNesting(text: string): number {
  type Tok = YAML.CST.Token | YAML.CST.SourceToken
  // Work in document order: a token to walk, or the end of an open collection.
  type Todo = { readonly tok: Tok } | { readonly close: true }
  type Open = { max: number; readonly anchors: string[] }
  const heights = new Map<string, number>() // an anchor's node, once complete
  const pending = new Set<string>() // anchors of nodes still open
  let anchors: string[] = [] // anchors waiting for the next node
  let deepest = 0 // the deepest complete node so far
  let result = 0
  const open: Open[] = []
  const done = (h: number): void => {
    for (const a of anchors) heights.set(a, h)
    anchors = []
    if (h > deepest) deepest = h
    const top = open[open.length - 1]
    if (top === undefined) result = Math.max(result, h)
    else top.max = Math.max(top.max, h)
  }
  const todo: Todo[] = []
  for (const tok of new YAML.Parser().parse(text)) {
    todo.push({ tok })
    while (todo.length > 0) {
      const x = todo.pop()!
      if ('close' in x) {
        const o = open.pop()!
        const h = 1 + o.max
        for (const a of o.anchors) {
          heights.set(a, h)
          pending.delete(a)
        }
        if (h > deepest) deepest = h
        const top = open[open.length - 1]
        if (top === undefined) result = Math.max(result, h)
        else top.max = Math.max(top.max, h)
        continue
      }
      const t = x.tok
      const later: Tok[] = []
      switch (t.type) {
        case 'anchor':
          anchors.push(t.source.slice(1))
          break
        case 'alias': {
          const name = t.source.slice(1)
          done(pending.has(name) ? Infinity : (heights.get(name) ?? deepest))
          break
        }
        case 'scalar':
        case 'single-quoted-scalar':
        case 'double-quoted-scalar':
          done(0)
          break
        case 'document':
          later.push(...t.start)
          if (t.value) later.push(t.value)
          break
        case 'block-map':
        case 'block-seq':
        case 'flow-collection': {
          const o: Open = { max: 0, anchors }
          for (const a of anchors) pending.add(a)
          anchors = []
          open.push(o)
          if (t.type === 'flow-collection') later.push(t.start)
          for (const it of t.items) {
            later.push(...it.start)
            if (it.key) later.push(it.key)
            if (it.sep) later.push(...it.sep)
            if (it.value) later.push(it.value)
          }
          todo.push({ close: true })
          break
        }
        default:
          break
      }
      if (t.type === 'block-scalar') {
        // its props (an anchor, a tag) come before the scalar itself
        for (const p of t.props) if (p.type === 'anchor') anchors.push(p.source.slice(1))
        done(0)
        continue
      }
      for (let i = later.length - 1; i >= 0; i--) todo.push({ tok: later[i]! })
    }
  }
  return result
}

