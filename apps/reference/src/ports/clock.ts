/** Time and identity as dependencies. Source: iris, `server/src/ports/clock.ts`. */
export type Clock = { now(): Date }

export type Ids = { next(): string }

export const systemClock: Clock = { now: () => new Date() }

export const systemIds: Ids = { next: () => crypto.randomUUID() }
