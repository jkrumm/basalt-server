const POLL_MS = 10

/**
 * Polls `check` until it returns a truthy value, and returns that value. After `timeoutMs` it throws
 * and names `label`, also when a check itself never settles. What `check` throws is thrown on.
 */
export async function until<T>(
  check: () => T | Promise<T>,
  label: string,
  timeoutMs = 5000,
): Promise<NonNullable<T>> {
  const expired = Promise.withResolvers<never>()
  const deadline = setTimeout(
    () => expired.reject(new Error(`timed out after ${timeoutMs} ms waiting for ${label}`)),
    timeoutMs,
  )
  let poll: ReturnType<typeof setTimeout> | undefined
  try {
    for (;;) {
      const value = await Promise.race([check(), expired.promise])
      if (value) return value
      const next = new Promise((resolve) => {
        poll = setTimeout(resolve, POLL_MS)
      })
      await Promise.race([next, expired.promise])
    }
  } finally {
    clearTimeout(deadline)
    clearTimeout(poll)
  }
}
