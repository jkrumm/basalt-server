/**
 * A summary service that is not there: `recordingFetch` answers what the test scripts, so the client runs its real
 * stages (rate limit, retries, breaker) on a `TestClock` with no socket open. `settle` moves the clock while the
 * program runs, because a retry sleeps on it.
 */
import { tracingLayer } from 'basalt-server/effect/tracing'
import { recordingFetch } from 'basalt-server/test'
import { testRuntime } from 'basalt-server/test/effect'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import { START } from './services.ts'
import { httpSummaries, Summaries, type SummaryRequest } from '../../src/services/summary.ts'

export const UPSTREAM = 'https://summary.example.test/base'

/** Answers the Nth call (from 1) with what `answer` says. */
export function scriptedUpstream(answer: (call: number) => Response) {
  let calls = 0
  return recordingFetch(() => answer(++calls))
}

export const summarized = (summary: string) => Response.json({ summary }, { status: 200 })

/** The summaries over the scripted upstream, on a clock that moves only when `settle` says. */
export async function summariesOn(upstream: ReturnType<typeof scriptedUpstream>) {
  const layer = httpSummaries({ url: UPSTREAM, token: 'summary-token' }).pipe(
    Layer.provideMerge(tracingLayer),
  )
  const clock = await testRuntime(layer, { start: START })
  const summarize = (request: SummaryRequest) =>
    clock.run(
      Summaries.use((summaries) => summaries.summarize(request)).pipe(
        Effect.provideService(FetchHttpClient.Fetch, upstream.fetch),
        Effect.exit,
      ),
    )
  /** Moves the clock in `stepMs` steps until `work` ends: the virtual time it took. */
  const settle = async <T>(work: Promise<T>, stepMs = 100) => {
    const state = { done: false }
    const finished = work.finally(() => {
      state.done = true
    })
    const began = await clock.run(Clock.currentTimeMillis)
    while (!state.done) {
      await clock.advance(stepMs)
      await Bun.sleep(0)
    }
    const result = await finished
    return { result, tookMs: (await clock.run(Clock.currentTimeMillis)) - began }
  }
  return { ...clock, summarize, settle }
}
