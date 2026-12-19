/**
 * Whether an error says the database is away, as opposed to a bug. One rule for the edge (`createErrorProblem`) and
 * for a db layer that retries; it imports no Elysia, so `basalt-server/effect/db` can hand it out.
 */
import * as Cause from 'effect/Cause'
import * as Predicate from 'effect/Predicate'
import { ConnectionError, isSqlError, StatementTimeoutError } from 'effect/sql/SqlError'

/**
 * What a Postgres or socket error carries when the server is away, refuses to start a session, ends one or cannot
 * answer in time: shutdown (57P01, 57P02), starting up (57P03), a statement cancelled by `statement_timeout` or an
 * operator (57014), a connection class (08), the socket's own (Bun 1.5.0 reports an unreachable host or network as
 * EHOSTUNREACH or ENETUNREACH where 1.4.5 said ECONNREFUSED) and a host name that does not resolve. They count only
 * inside a SQL error: the same socket code from an HTTP upstream is no database outage.
 */
const AWAY_CODES = new Set([
  '57P01',
  '57P02',
  '57P03',
  '57014',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
])

/** `inSql` is whether a SQL error has been passed on the way down. */
function isAway(error: unknown, inSql: boolean, depth: number): boolean {
  if (depth > 6 || typeof error !== 'object' || error === null) return false
  if (Cause.isCause(error)) {
    return error.reasons.some((reason) =>
      Predicate.isTagged(reason, 'Fail')
        ? isAway(reason.error, inSql, depth + 1)
        : Predicate.isTagged(reason, 'Die') && isAway(reason.defect, inSql, depth + 1),
    )
  }
  if (error instanceof ConnectionError || error instanceof StatementTimeoutError) return true
  if (inSql && 'code' in error && typeof error.code === 'string') {
    if (AWAY_CODES.has(error.code) || error.code.startsWith('08')) return true
  }
  const inside = inSql || isSqlError(error)
  if (isSqlError(error)) return isAway(error.reason, inside, depth + 1)
  return 'cause' in error && isAway(error.cause, inside, depth + 1)
}

/**
 * A connection the database refused or lost, or a statement it cancelled, however it is wrapped: a driver's error, a
 * `Cause` that holds the SQL error (what Drizzle's Effect driver raises), or the SQL error's own reason. Such a
 * failure may succeed when tried again; anything else is a bug.
 */
export const isDatabaseUnavailable = (error: unknown): boolean => isAway(error, false, 0)
