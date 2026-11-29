# rv154-j8-created-reentry-required — expectation from the reference model, not from Lightbend

kind: o3co-J8
lightbend-1.4.10: {"d":{"k":[1]},"p":[1]}

resolution-model §11 J8 [o3co]: a reference that §5.5 creates is marked as (its origin, its path), and this case is the cost of that rule.

- `${d}` restricted to `k` returns a §5.5 rewrite. `d.k`'s stack `[${?zz}, [1]]` carries ignored fallbacks, so §5.5 creates `${d.k}`. It is required, like `${d}`.
- Looking that reference up re-runs `${d}` restricted. The restricted result is not memoized, because a path mapping was added. §5.5 therefore creates `${d.k}` again, with the same marker, so the lookup is a re-entry (§6.2). The catching frame is required, so the resolve fails: `${d.k}` was part of a cycle.
- Lightbend 1.4.10 replaces the node in its partly resolved tree instead of rebuilding it, so it never meets the same reference again. It gives the value above.
- The released 1.14.x (py v1.14.3) gives `{"d": {}}` here, silently dropping `d.k` and `p`.
- #149 tracks Lightbend parity on these shapes (post-window). The realistic form of this shape is `d { k = ${?ENV_K} }` in place of `d.k = ${?zz}`.

See docs/resolution-model.md (§6.1, §10.1, §11 J8, §12) and docs/fixture-conventions.md "Resolution-model fixtures".
