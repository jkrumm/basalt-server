/** A job without Effect: the reference app's own jobs are Effect (`jobLayer`), so this is where `startJob` and `runJob` show. */
import { expect, test } from 'bun:test'
import { DURATION_BOUNDARIES, runJob, startJob } from 'basalt-server/job'
import { recordingTelemetry, until } from 'basalt-server/test'
import { withSpan } from 'basalt-server/telemetry'

test('startJob runs a named job on an interval in a root span, reports a failure and stops on drain', async () => {
  const recording = recordingTelemetry()
  const failures: unknown[] = []
  let runs = 0
  const job = startJob({
    name: 'notes.purge',
    schedule: 5,
    immediate: true,
    run: async () => {
      if (++runs === 1) throw new Error('database unreachable')
      return runs
    },
    report: (error) => failures.push(error),
  })
  try {
    await until(() => runs >= 2, 'a run after the failure')
  } finally {
    await job.stop()
  }
  const settled = runs
  const points = await recording.metrics()
  recording.stop()
  expect(failures).toHaveLength(1)
  expect(recording.spans[0]).toMatchObject({ name: 'job.notes.purge', parentSpanId: undefined })
  expect(points).toContainEqual(
    expect.objectContaining({
      name: 'basalt.job.runs',
      attributes: { job: 'notes.purge', outcome: 'error' },
    }),
  )
  expect(points).toContainEqual(
    expect.objectContaining({
      name: 'basalt.job.duration',
      value: expect.objectContaining({
        buckets: expect.objectContaining({ boundaries: DURATION_BOUNDARIES }),
      }),
    }),
  )
  await Bun.sleep(20)
  expect(runs).toBe(settled)
})

test('runJob is one run of work that has no schedule of its own, with its child spans nested', async () => {
  const recording = recordingTelemetry()
  try {
    expect(await runJob('notes.export', () => withSpan('notes.render', {}, () => 3))).toBe(3)
  } finally {
    recording.stop()
  }
  const [render, job] = recording.spans
  expect(job).toMatchObject({ name: 'job.notes.export', parentSpanId: undefined })
  expect(render).toMatchObject({ name: 'notes.render', parentSpanId: job?.spanId })
})
