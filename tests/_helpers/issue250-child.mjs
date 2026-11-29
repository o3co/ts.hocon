// Child process for issue250-heavy.test.ts: parses one generated document
// with the built package and prints the outcome as JSON. Run with a raised
// heap (and stack) by the test; argv: <dist entry> <shape> <n> [toObject].
const [dist, shape, ns, toObject] = process.argv.slice(2)
const n = Number(ns)
const { parse } = await import(dist)
const shapes = {
  // c_i = { v = ${c_(i-1)} {} }, c0 first: (N+1)(N+2)/2 + N + 2 objects per place.
  c: n => {
    let s = 'c0 = {}\n'
    for (let i = 1; i <= n; i++) s += `c${i} = { v = \${c${i - 1}} {} }\n`
    return s
  },
  // w_i = ${s_i} ${s_i}, s_i = { x = ${w_(i-1)} }: (N+1)(N+2) objects per place.
  w: n => {
    let s = 'w0 = {}\n'
    for (let i = 1; i <= n; i++) s += `s${i} = { x = \${w${i - 1}} }\nw${i} = \${s${i}} \${s${i}}\n`
    return s
  },
  // obj_i = { v = ${obj_(i-1)} }, obj0 first: a chain of objects, cached deep.
  obj: n => {
    let s = 'obj0 = { v = 1 }\n'
    for (let i = 1; i <= n; i++) s += `obj${i} = { v = \${obj${i - 1}} }\n`
    return s
  },
  // n copies of a 1,000-key object: (n + 1) × 1,001 cached paths, few objects.
  tpl: n => {
    let s = 't = {' + Array.from({ length: 1000 }, (_, i) => `k${i} = ${i}`).join(', ') + '}\n'
    for (let i = 0; i < n; i++) s += `c${i} = \${t}\n`
    return s
  },
}
try {
  const cfg = parse(shapes[shape](n))
  if (toObject === 'toObject') cfg.toObject()
  console.log(JSON.stringify({ outcome: 'loads' }))
} catch (e) {
  console.log(JSON.stringify({ outcome: e.name, message: e.message }))
}
