/** What a note is and the limits on it, as plain data. Nothing here reads a clock, a database or the network. */

export type Note = { readonly id: string; readonly body: string; readonly createdAt: Date }

export const NOTE_BODY_MAX = 2000
/** `GET /notes` answers the newest this many; there is no paging yet. */
export const NOTE_LIST_LIMIT = 100

/**
 * What a new note tells the mail gateway: its daily analytics summary, a real route of five integers.
 * The counters are a stand-in (one note, one room); no note text leaves the app.
 */
export const NOTE_CREATED_MESSAGE = {
  path: '/fpp-daily-analytics',
  body: { votes: 0, estimations: 0, rooms: 1, unique_users: 1, page_views: 0 },
} as const

const DAY_MS = 24 * 60 * 60 * 1000

/** Notes created before this instant are past a retention of `days`. */
export function retentionCutoff(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS)
}
