export type ManualClock = {
  now: () => Date
  advance(ms: number): void
}

/** A clock that starts at `start` and moves only when `advance` is called. */
export function manualClock(start: Date | string): ManualClock {
  let current = new Date(start).getTime()
  return {
    now: () => new Date(current),
    advance(ms) {
      current += ms
    },
  }
}
