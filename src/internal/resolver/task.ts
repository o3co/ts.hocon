/**
 * Recursion on an explicit stack.
 *
 * The resolver's recursion (a substitution's lookup resolves the slots on its
 * path, whose entries hold substitutions, …) and a field read through a chain
 * of lazy objects (an overlay over a §5.5 wrapper of an overlay …) nest as
 * deep as the document's chains of substitutions. Written as {@link Task}s and
 * driven by {@link run}, they never exhaust the engine's stack, however long
 * the chain (aliases of aliases, a chain of overrides written top-down).
 */

/**
 * A step that may need another: it yields the sub-task and is resumed with
 * the sub-task's result (or has its error thrown into it). The sub-task's
 * result type is not known to the yield expression, so it is `any`: each
 * call site names the type its callee returns.
 */
export type Task<T> = Generator<Task<unknown>, T, any>

/**
 * Run `task` to completion with an explicit stack of suspended tasks: one
 * engine frame per step, however deep the tasks nest. An error a task throws
 * is thrown into the task that started it, at its `yield`, so `try` /
 * `catch` / `finally` behave as for a call.
 */
export function run<T>(task: Task<T>): T {
  const stack: Task<unknown>[] = [task]
  let input: unknown
  let thrown = false
  let error: unknown
  for (;;) {
    const top = stack[stack.length - 1]!
    let step: IteratorResult<Task<unknown>, unknown>
    try {
      step = thrown ? top.throw(error) : top.next(input)
    } catch (e) {
      stack.pop()
      if (stack.length === 0) throw e
      thrown = true
      error = e
      continue
    }
    thrown = false
    if (step.done) {
      stack.pop()
      if (stack.length === 0) return step.value as T
      input = step.value
    } else {
      stack.push(step.value)
      input = undefined
    }
  }
}
