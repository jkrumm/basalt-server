/** Shut a provider down within a bound: it resolves, and says how it went, whatever the exporter does. */
export async function shutdownWithin(
  provider: { shutdown(): Promise<void> },
  ms: number,
): Promise<'flushed' | 'failed' | 'timed out'> {
  const { promise, resolve } = Promise.withResolvers<'timed out'>()
  const timer = setTimeout(() => resolve('timed out'), ms)
  const shutdown = provider.shutdown().then(
    () => 'flushed' as const,
    () => 'failed' as const,
  )
  try {
    return await Promise.race([shutdown, promise])
  } finally {
    clearTimeout(timer)
  }
}
