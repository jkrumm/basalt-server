/**
 * The summary service's client against a scripted upstream, on a TestClock: what a 429 with `Retry-After` and a 5xx
 * storm do to the requests it sends, and what the spans of each say.
 */
import { SpanStatusCode } from 'basalt-server/telemetry'
import { recordingTelemetry } from 'basalt-server/test'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import { Summaries, summariesOff } from '../src/services/summary.ts'
import { UPSTREAM, scriptedUpstream, summariesOn, summarized } from './support/upstream.ts'

let telemetry: ReturnType<typeof recordingTelemetry>

beforeEach(() => {
  telemetry = recordingTelemetry()
})

afterEach(() => {
  telemetry.stop()
})

/** The reason of a failed exit, or the exit itself when it succeeded. */
const failure = (exit: Exit.Exit<string, { readonly reason: string }>) =>
  Exit.isFailure(exit) ? Option.map(Exit.findErrorOption(exit), (error) => error.reason) : exit

const clientSpans = () => telemetry.spans.filter((span) => span.name === 'POST')
const requestSpans = () => telemetry.spans.filter((span) => span.name === 'summary.request')

test('posts the text with the bearer token to the base URL, and answers the summary', async () => {
  const upstream = scriptedUpstream(() => summarized('short'))
  const on = await summariesOn(upstream)
  const { result } = await on.settle(on.summarize({ text: 'a long note', maxWords: 10 }))
  expect(Exit.isSuccess(result) && result.value).toBe('short')
  expect(upstream.calls).toEqual([
    {
      method: 'POST',
      url: `${UPSTREAM}/summarize`,
      headers: expect.objectContaining({
        authorization: 'Bearer summary-token',
        'content-type': 'application/json',
      }),
      body: '{"text":"a long note","maxWords":10}',
    },
  ])
})

test('a 429 with Retry-After waits that long once, then succeeds, and the retry is on the span', async () => {
  const upstream = scriptedUpstream((call) =>
    call === 1
      ? new Response('slow down', { status: 429, headers: { 'retry-after': '2' } })
      : summarized('short'),
  )
  const on = await summariesOn(upstream)
  const { result, tookMs } = await on.settle(on.summarize({ text: 'a long note' }))

  expect(Exit.isSuccess(result) && result.value).toBe('short')
  // One wait of the length the server asked for, and one retry: not the SDK's backoff on top of the limiter's.
  expect(tookMs).toBe(2000)
  expect(upstream.calls).toHaveLength(2)
  // The refused request and the retried one are two client spans under the one span of the call.
  const [parent] = requestSpans()
  expect(
    clientSpans().map((span) => [span.parentSpanId, span.attributes['http.response.status_code']]),
  ).toEqual([
    [parent?.spanId, 429],
    [parent?.spanId, 200],
  ])
  expect(parent?.status.code).toBe(SpanStatusCode.UNSET)
})

test('a 429 that asks for longer than the call may take is cut at the limit of the call, with the reason on the span', async () => {
  const upstream = scriptedUpstream(
    () => new Response(null, { status: 429, headers: { 'retry-after': '3600' } }),
  )
  const on = await summariesOn(upstream)
  const { result, tookMs } = await on.settle(on.summarize({ text: 'a long note' }))
  // The limiter waits what the server asks; the call's own timeout is what ends it, and only the one request went out.
  expect(failure(result)).toEqual(Option.some('timeout'))
  expect(tookMs).toBe(8000)
  expect(upstream.calls).toHaveLength(1)
  expect(requestSpans().map((span) => span.attributes['summary.failure'])).toEqual(['timeout'])
})

test('five failed calls open the circuit: the sixth sends nothing, and a minute later one probe goes out', async () => {
  const upstream = scriptedUpstream(() => new Response('boom', { status: 503 }))
  const on = await summariesOn(upstream)

  const reasons: unknown[] = []
  for (let call = 1; call <= 5; call++) {
    reasons.push(failure((await on.settle(on.summarize({ text: 'x' }))).result))
  }
  expect(reasons).toEqual(Array.from({ length: 5 }, () => Option.some('upstream_error')))
  // Each call is tried three times: the request and two retries.
  expect(upstream.calls).toHaveLength(15)

  const refused = await on.settle(on.summarize({ text: 'x' }))
  expect(failure(refused.result)).toEqual(Option.some('circuit_open'))
  expect(refused.tookMs).toBe(0)
  expect(upstream.calls).toHaveLength(15)
  expect(requestSpans().map((span) => span.attributes['summary.failure'])).toEqual([
    ...Array.from({ length: 5 }, () => 'upstream_error'),
    'circuit_open',
  ])
  // The refused call has no client span: it never reached the network.
  expect(clientSpans()).toHaveLength(15)

  await on.advance(60_000)
  await on.settle(on.summarize({ text: 'x' }))
  // Half open: one probe, tried three times like any call, and its failure shuts the circuit again.
  expect(upstream.calls).toHaveLength(18)
  const shut = await on.settle(on.summarize({ text: 'x' }))
  expect(failure(shut.result)).toEqual(Option.some('circuit_open'))
  expect(upstream.calls).toHaveLength(18)
})

test('an answer that is no summary, and a service that never answers, are refused', async () => {
  const wrong = await summariesOn(scriptedUpstream(() => Response.json({ other: 1 })))
  expect(failure((await wrong.settle(wrong.summarize({ text: 'x' }))).result)).toEqual(
    Option.some('bad_answer'),
  )

  const silent = await summariesOn(
    // A fetch that ends only when its request is cancelled.
    (() => {
      const upstream = scriptedUpstream(() => summarized('unused'))
      return {
        ...upstream,
        fetch: Object.assign(
          (_input: string | URL | Request, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')))
            }),
          { preconnect() {} },
        ),
      }
    })(),
  )
  const { result, tookMs } = await silent.settle(silent.summarize({ text: 'x' }))
  expect(failure(result)).toEqual(Option.some('timeout'))
  expect(tookMs).toBe(8000)
})

test('with no service configured every call is refused, and nothing is tried', async () => {
  const exit = await Effect.runPromise(
    Summaries.use((summaries) => summaries.summarize({ text: 'x' })).pipe(
      Effect.provide(summariesOff),
      Effect.exit,
    ),
  )
  expect(failure(exit)).toEqual(Option.some('not_configured'))
})
