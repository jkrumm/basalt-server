/**
 * An error as one line. A query error carries its parameters in the message, so its cause (what the database
 * said) is printed in its place. It never throws: the crash handler prints whatever was thrown.
 */
export function errorLine(error: unknown): string {
  try {
    const shown = error instanceof Error && error.cause instanceof Error ? error.cause : error
    const text = shown instanceof Error ? shown.message || shown.name : String(shown)
    return text.replace(/\s+/g, ' ').trim()
  } catch {
    return 'an error that cannot be printed'
  }
}
