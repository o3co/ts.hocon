/** Small helpers shared by the resolver modules. */

const NON_BARE_KEY = /[^a-zA-Z0-9\-_]/

/**
 * A path as HOCON path text, for error messages: a segment that is empty or
 * not a bare key is quoted.
 */
export function pathToKey(path: readonly string[]): string {
  return path
    .map((t) => (t === '' || NON_BARE_KEY.test(t) ? `"${t.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : t))
    .join('.')
}

export function isFileNotFoundError(e: unknown): boolean {
  if (!(e instanceof Error)) return false
  const code = (e as NodeJS.ErrnoException).code
  if (code === 'ENOENT' || code === 'MODULE_NOT_FOUND') return true
  // Fallback for custom readFile implementations that don't set .code
  const msg = e.message.toLowerCase()
  return msg.includes('not found') || msg.includes('no such file') || msg.includes('enoent')
}
