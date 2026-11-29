kind: o3co-J10
lightbend-1.4.10: {"a": {"x": {"y": 1}}, "c": {"y": {"x": []}}, "d": {"y": 1}}

# rv163 — a document list is folded once (resolution-model §11 J10)

`c = ${?c}` folds c's object under itself, and `a = ${c.y}` reads it through a restricted lookup. The
document list `[${?a.x}]` is then one written occurrence met twice. §10.2 item 9 folds it once (a document
list is inert), and so `c.y.x` comes out as `[{y: 1}]`. Lightbend 1.4.10 gives `[]`, and so does this
document's rv164, which differs only in its first line (`d = ${a}` instead of `d = ${a.x}`).

The round-2 model (7e50a01), which folded both copies, gives the opposite pair: `[]` here and `[{y: 1}]` on
rv164. Which answer comes out depends on whether a slot is a merged leaf or a document slot (§3.5), which
the copy count decides; #154 replaces that instance-based identity with a structural one. Until then this
case is pinned as J10's outcome, from the reference model.
