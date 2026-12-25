import { afterEach, expect, test } from 'bun:test'

import {
  createLifecycle,
  DRAIN_DEADLINE_MS,
  type Lifecycle,
  type LifecycleOptions,
} from '../../src/lifecycle/index.ts'
import { dropLogErrorMessages } from '../../src/telemetry/index.ts'
import { recordingTelemetry, type RecordingTelemetry } from '../../src/test-kit/telemetry.ts'

type Event = Parameters<NonNullable<LifecycleOptions['process']>['on']>[0]

/** A process, a clock and a deadline that move only when the test says so. */
function setup(options: Partial<LifecycleOptions> & { realTimers?: boolean } = {}) {
  const { realTimers = false, ...overrides } = options
  const handlers = new Map<Event, (cause: unknown) => void>()
  const lines: string[] = []
  const errors: string[] = []
  const exits: number[] = []
  const timer: { ms?: number; fire?: () => void; cancelled: boolean } = { cancelled: false }
  const exited = Promise.withResolvers<number>()
  let now = 0
  const timers: NonNullable<LifecycleOptions['timers']> = {
    after(ms, task) {
      timer.ms = ms
      timer.fire = task
      return () => {
        timer.cancelled = true
      }
    },
  }
  const lifecycle = createLifecycle({
    version: 'abc',
    process: { on: (event, listener) => handlers.set(event, listener) },
    exit: (code) => {
      exits.push(code)
      exited.resolve(code)
    },
    clock: { now: () => now },
    console: { log: (line) => lines.push(line), error: (line) => errors.push(line) },
    ...(realTimers ? {} : { timers }),
    ...overrides,
  })
  const emit = (event: Event, cause?: unknown) => handlers.get(event)?.(cause)
  const advance = (ms: number) => {
    now += ms
  }
  return { lifecycle, emit, advance, lines, errors, exits, timer, exited: exited.promise }
}

/** Lets every pending microtask run. */
const settle = () => Bun.sleep(0)

test.each(['SIGTERM', 'SIGINT'] as const)(
  '%s runs the steps in order, once, and exits 0',
  async (signal) => {
    const { lifecycle, emit, advance, lines, errors, exits, timer, exited } = setup()
    const ran: string[] = []
    const first = Promise.withResolvers<void>()
    lifecycle.onDrain('listener', async () => {
      ran.push(`listener ${lifecycle.health.report().status}`)
      await first.promise
    })
    lifecycle.onDrain('database', () => ran.push('database'))
    emit(signal)
    await settle()
    expect(ran).toEqual(['listener draining'])
    advance(5)
    first.resolve()
    expect(await exited).toBe(0)
    expect(ran).toEqual(['listener draining', 'database'])
    expect(exits).toEqual([0])
    expect(timer).toMatchObject({ ms: DRAIN_DEADLINE_MS, cancelled: true })
    expect(lines).toEqual([`${signal}: draining`, 'drained in 5 ms'])
    expect(errors).toEqual([])
  },
)

test.each([
  [
    'a step of 600.4 ms is named with its rounded time',
    undefined,
    600.4,
    ['drain: step "jobs" took 600 ms'],
  ],
  ['a step of exactly 500 ms is named', undefined, 500, ['drain: step "jobs" took 500 ms']],
  ['a step of 100 ms is not named', undefined, 100, []],
  ['slowStepMs: 0 names a step that took no time', 0, 0, ['drain: step "jobs" took 0 ms']],
] as const)('%s', async (_, slowStepMs, ms, named) => {
  const { lifecycle, emit, advance, lines, exited } = setup(
    slowStepMs === undefined ? {} : { slowStepMs },
  )
  const seen: string[][] = []
  lifecycle.onDrain('jobs', () => advance(ms))
  lifecycle.onDrain('database', () => {
    seen.push([...lines])
  })
  emit('SIGTERM')
  await exited
  // The slow step is named before the next one starts.
  expect(seen).toEqual([['SIGTERM: draining', ...named]])
  const next = slowStepMs === 0 ? ['drain: step "database" took 0 ms'] : []
  expect(lines).toEqual(['SIGTERM: draining', ...named, ...next, `drained in ${Math.round(ms)} ms`])
})

test.each([
  ['within its declared time logs no warning', 7000, []],
  ['beyond its declared time logs one', 7001, ['drain: step "jobs" took 7001 ms']],
] as const)('a step %s', async (_, ms, named) => {
  const { lifecycle, emit, advance, lines, exited } = setup()
  lifecycle.onDrain('jobs', () => advance(ms), { expectedMs: 7000 })
  const recording = recordingTelemetry()
  try {
    emit('SIGTERM')
    await exited
    const warnings = recording.logs.filter((log) => log.severityText === 'WARN')
    expect(warnings.map((log) => log.body)).toEqual([...named])
    expect(lines).toEqual(['SIGTERM: draining', ...named, `drained in ${ms} ms`])
  } finally {
    await recording.stop()
  }
})

test('a slow step that fails prints only its failure line', async () => {
  const { lifecycle, emit, advance, lines, errors, exited } = setup({ slowStepMs: 0 })
  lifecycle.onDrain('jobs', () => {
    advance(600)
    throw new Error('boom')
  })
  emit('SIGTERM')
  expect(await exited).toBe(1)
  expect(lines).toEqual(['SIGTERM: draining', 'drained in 600 ms'])
  expect(errors).toEqual(['drain: step "jobs" failed: boom'])
})

test('a second signal during the drain does nothing', async () => {
  const { lifecycle, emit, exits } = setup()
  let runs = 0
  const held = Promise.withResolvers<void>()
  lifecycle.onDrain('listener', () => {
    runs += 1
    return held.promise
  })
  emit('SIGTERM')
  emit('SIGTERM')
  emit('SIGINT')
  await settle()
  expect(exits).toEqual([])
  held.resolve()
  await settle()
  expect([runs, exits]).toEqual([1, [0]])
})

test('a step that never ends exits 1 at the deadline and is named', async () => {
  const { lifecycle, emit, errors, exits, timer } = setup({ deadlineMs: 100 })
  const ran: string[] = []
  const stuck = Promise.withResolvers<void>()
  lifecycle.onDrain('database', () => stuck.promise)
  lifecycle.onDrain('telemetry', () => ran.push('telemetry'))
  emit('SIGTERM')
  await settle()
  timer.fire?.()
  expect(exits).toEqual([1])
  expect(errors).toEqual(['drain: stuck in step "database" after 100 ms'])
  // The step ending late runs nothing more and does not exit again.
  stuck.resolve()
  await settle()
  expect([ran, exits]).toEqual([[], [1]])
})

test('past the deadline the last steps run once, and a stuck step that returns late changes nothing', async () => {
  recording = recordingTelemetry()
  const { lifecycle, emit, exits, timer, exited } = setup()
  const ran: string[] = []
  const stuck = Promise.withResolvers<void>()
  const flush = Promise.withResolvers<void>()
  lifecycle.onDrain('listener', () => stuck.promise)
  lifecycle.onDrain('database', () => ran.push('database'))
  lifecycle.onDrain(
    'telemetry',
    async () => {
      ran.push('telemetry')
      await flush.promise
    },
    { last: true },
  )
  lifecycle.onDrain('runtime', () => ran.push('runtime'), { last: true })
  emit('SIGTERM')
  await settle()
  timer.fire?.()
  stuck.resolve()
  await settle()
  expect([ran, exits]).toEqual([['telemetry'], []])
  flush.resolve()
  expect(await exited).toBe(1)
  await settle()
  expect([ran, exits]).toEqual([['telemetry', 'runtime'], [1]])
  expect(events(recording)).toEqual(['drain.start', 'drain.stuck'])
})

test('a lone stuck step that returns after the exit does not exit again', async () => {
  const { lifecycle, emit, lines, exits, timer } = setup()
  const stuck = Promise.withResolvers<void>()
  lifecycle.onDrain('telemetry', () => stuck.promise, { last: true })
  emit('SIGTERM')
  await settle()
  timer.fire?.()
  stuck.resolve()
  await settle()
  expect([exits, lines]).toEqual([[1], ['SIGTERM: draining']])
})

test('a stuck last step is not started again, and the ones after it get one second', async () => {
  const { lifecycle, emit, exits, timer } = setup()
  const ran: string[] = []
  for (const name of ['runtime', 'telemetry', 'never']) {
    lifecycle.onDrain(
      name,
      () => {
        ran.push(name)
        return new Promise(() => {})
      },
      { last: true },
    )
  }
  emit('SIGTERM')
  await settle()
  timer.fire?.()
  await settle()
  expect([ran, exits, timer.ms]).toEqual([['runtime', 'telemetry'], [], 1000])
  timer.fire?.()
  expect(exits).toEqual([1])
})

test('the deadline runs on a real timer too', async () => {
  const { lifecycle, emit, errors, exited } = setup({ deadlineMs: 5, realTimers: true })
  lifecycle.onDrain('jobs', () => new Promise(() => {}))
  emit('SIGTERM')
  expect(await exited).toBe(1)
  expect(errors).toEqual(['drain: stuck in step "jobs" after 5 ms'])
})

test('a drain that ends cancels its real timer', async () => {
  const { emit, exited, errors } = setup({ deadlineMs: 60_000, realTimers: true })
  emit('SIGTERM')
  expect(await exited).toBe(0)
  expect(errors).toEqual([])
})

test('a step that throws is logged, the others run, and the exit is 1', async () => {
  const { lifecycle, emit, errors, exited } = setup()
  const ran: string[] = []
  lifecycle.onDrain('listener', () => {
    throw new Error('boom')
  })
  lifecycle.onDrain('jobs', () => Promise.reject(new Error('late\nboom')))
  lifecycle.onDrain('database', () => ran.push('database'))
  emit('SIGTERM')
  expect(await exited).toBe(1)
  expect(ran).toEqual(['database'])
  expect(errors).toEqual([
    'drain: step "listener" failed: boom',
    'drain: step "jobs" failed: late boom',
  ])
})

test.each(['uncaughtException', 'unhandledRejection'] as const)(
  'an %s drains and exits 1',
  async (crash) => {
    const { lifecycle, emit, lines, errors, exits, exited } = setup()
    const ran: string[] = []
    lifecycle.onDrain('database', () => ran.push('database'))
    emit(crash, new Error('broken'))
    expect(await exited).toBe(1)
    expect(ran).toEqual(['database'])
    expect(exits).toEqual([1])
    expect(lines[0]).toBe(`${crash}: draining`)
    expect(errors).toEqual([`${crash}: broken`])
  },
)

test('a crash during a signal drain turns the exit to 1', async () => {
  const { lifecycle, emit, exits } = setup()
  const held = Promise.withResolvers<void>()
  lifecycle.onDrain('listener', () => held.promise)
  emit('SIGTERM')
  emit('unhandledRejection', 'broken')
  held.resolve()
  await settle()
  expect(exits).toEqual([1])
})

test('boot steps run as called and return their results', async () => {
  const { lifecycle, exits } = setup()
  expect(await lifecycle.boot('environment', () => 1)).toBe(1)
  expect(await lifecycle.boot('migration', async () => 'done')).toBe('done')
  expect(exits).toEqual([])
})

test('a failing boot step prints one line and exits 1', async () => {
  const { lifecycle, errors, exits } = setup()
  const drained: string[] = []
  lifecycle.onDrain('telemetry', () => drained.push('telemetry'), { last: true })
  lifecycle.onDrain('database', () => drained.push('database'))
  let after = false
  const next = async () => {
    await lifecycle.boot('migration', () => Promise.reject(new Error('no\n  database')))
    after = true
  }
  void next()
  await settle()
  expect(errors).toEqual(['boot failed at "migration": no database'])
  expect(exits).toEqual([1])
  expect(after).toBe(false)
  expect(drained).toEqual(['database', 'telemetry'])
})

test('a requested clean stop reports a timed-out step and still flushes', async () => {
  const { lifecycle, errors, exits } = setup({ realTimers: true })
  let flushed = false
  lifecycle.onDrain('jobs', () => new Promise(() => {}), { timeoutMs: 10 })
  lifecycle.onDrain('telemetry', () => (flushed = true))
  await lifecycle.stop('watchdog', 0)
  expect(errors).toEqual(['drain: step "jobs" failed: timed out after 10 ms'])
  expect([flushed, exits]).toEqual([true, [0]])
})

test('an uncaught exception reaches the logger with its original stack', async () => {
  const causes: unknown[] = []
  const { emit, exited } = setup({ console: { log() {}, error: (_, cause) => causes.push(cause) } })
  const error = new Error('broken')
  emit('uncaughtException', error)
  expect(await exited).toBe(1)
  expect(causes[0]).toBe(error)
  expect(error.stack).toContain('lifecycle.test.ts')
})

test('no boot step starts once the drain has begun', async () => {
  const { lifecycle, emit, exits } = setup()
  const held = Promise.withResolvers<void>()
  lifecycle.onDrain('database', () => held.promise)
  emit('SIGTERM')
  let started = false
  void lifecycle.boot('listen', () => {
    started = true
  })
  await settle()
  expect([started, exits]).toEqual([false, []])
})

test('a step added by a boot step in flight at the signal is drained', async () => {
  const { lifecycle, emit, exits } = setup()
  const ran: string[] = []
  const held = Promise.withResolvers<void>()
  lifecycle.onDrain('first', () => held.promise)
  const composed = lifecycle.boot('compose', () => 'database')
  emit('SIGTERM')
  const name = await composed
  lifecycle.onDrain(name, () => ran.push(name))
  held.resolve()
  await settle()
  expect([ran, exits]).toEqual([['database'], [0]])
})

test('a boot step that fails during a drain leaves the exit to the drain, as 1', async () => {
  const { lifecycle, emit, errors, exits } = setup()
  const held = Promise.withResolvers<void>()
  const step = Promise.withResolvers<void>()
  lifecycle.onDrain('database', () => held.promise)
  void lifecycle.boot('migration', () => step.promise)
  emit('SIGTERM')
  step.reject(new Error('cut off'))
  await settle()
  expect(exits).toEqual([])
  held.resolve()
  await settle()
  expect(exits).toEqual([1])
  expect(errors).toEqual(['boot failed at "migration": cut off'])
})

test.each(['SIGTERM', 'SIGINT'] as const)(
  '%s with a linger answers 503 and runs no step until it is over',
  async (signal) => {
    const waits: { ms: number; fire(): void }[] = []
    const { lifecycle, emit, lines, exited } = setup({
      lingerMs: 7000,
      timers: {
        after(ms, task) {
          waits.push({ ms, fire: task })
          return () => {}
        },
      },
    })
    const ran: string[] = []
    lifecycle.onDrain('listener', () => ran.push('listener'))
    emit(signal)
    await settle()
    expect(lifecycle.health.response().status).toBe(503)
    expect(waits.map((wait) => wait.ms)).toEqual([DRAIN_DEADLINE_MS, 7000])
    expect(ran).toEqual([])
    waits[1]?.fire()
    expect(await exited).toBe(0)
    expect(ran).toEqual(['listener'])
    expect(lines).toEqual([
      `${signal}: draining`,
      'drain: lingering 7000 ms before the first step',
      'drained in 0 ms',
    ])
  },
)

test.each([
  ['stop()', (lifecycle: Lifecycle) => void lifecycle.stop('restart'), 0],
  [
    'a failed boot',
    (lifecycle: Lifecycle) =>
      void lifecycle.boot('migrate', () => {
        throw new Error('broken')
      }),
    1,
  ],
  ['a crash', (_: Lifecycle, emit: (event: Event) => void) => emit('uncaughtException'), 1],
] as const)('%s does not linger', async (_, act, code) => {
  const { lifecycle, emit, lines, exited } = setup({ lingerMs: 7000 })
  act(lifecycle, emit)
  expect(await exited).toBe(code)
  expect(lines.filter((line) => line.includes('lingering'))).toEqual([])
})

test.each([-1, Number.NaN, DRAIN_DEADLINE_MS])('a linger of %p ms is refused', (lingerMs) => {
  expect(() => setup({ lingerMs })).toThrow('lingerMs must be from 0 to below 20000')
})

let recording: RecordingTelemetry | undefined
afterEach(() => {
  recording?.stop()
  recording = undefined
})

const events = (telemetry: RecordingTelemetry) =>
  telemetry.logs.map((log) => log.attributes['basalt.lifecycle.event'])

/** A query error: the outer message holds the parameters, the cause is what the database said. */
const queryError = () =>
  new TypeError('select * from users where email = $1 -- params: secret-param', {
    cause: new Error('relation "users" does not exist'),
  })

test.each(['uncaughtException', 'unhandledRejection'] as const)(
  'an %s is one ERROR log record with its type and stack, never a query error message',
  async (crash) => {
    recording = recordingTelemetry()
    const { emit, exited } = setup()
    emit(crash, queryError())
    expect(await exited).toBe(1)
    const crashes = recording.logs.filter(
      (log) => log.attributes['basalt.lifecycle.event'] === 'crash',
    )
    expect(crashes).toHaveLength(1)
    const [log] = crashes
    expect(log?.scope).toBe('basalt-server/lifecycle')
    expect(log?.severityText).toBe('ERROR')
    expect(log?.body).toBe(crash)
    expect(log?.attributes['exception.type']).toBe('TypeError')
    expect(log?.attributes['exception.message']).toBe('relation "users" does not exist')
    const stack = String(log?.attributes['exception.stacktrace'])
    expect(stack).toStartWith('    at ')
    expect(stack).toContain('lifecycle.test.ts')
    expect(JSON.stringify(recording.logs)).not.toContain('secret-param')
  },
)

test('a message line that looks like a frame does not start the stack', async () => {
  recording = recordingTelemetry()
  const { emit, exited } = setup()
  emit('uncaughtException', new Error('select 1\n  at $1 -- params: secret-param'))
  await exited
  const [log] = recording.logs.filter(
    (entry) => entry.attributes['basalt.lifecycle.event'] === 'crash',
  )
  expect(String(log?.attributes['exception.stacktrace'])).toContain('lifecycle.test.ts')
  expect(JSON.stringify(log?.attributes['exception.stacktrace'])).not.toContain('secret-param')
})

test('a stack that does not hold its message is not recorded', async () => {
  recording = recordingTelemetry()
  const { emit, exited } = setup()
  const error = new Error('select 1\n  at $1 -- params: secret-param')
  error.stack = 'Error: rewritten\n    at somewhere (file.ts:1:1)\n  at $1 -- params: secret-param'
  emit('uncaughtException', error)
  await exited
  const [log] = recording.logs.filter(
    (entry) => entry.attributes['basalt.lifecycle.event'] === 'crash',
  )
  expect(log?.attributes).not.toHaveProperty('exception.stacktrace')
})

test('a thrown value that is no Error has the type _OTHER and no stack', async () => {
  recording = recordingTelemetry()
  const { emit, exited } = setup()
  emit('unhandledRejection', 'broken')
  await exited
  const [log] = recording.logs.filter(
    (entry) => entry.attributes['basalt.lifecycle.event'] === 'crash',
  )
  expect(log?.attributes['exception.type']).toBe('_OTHER')
  expect(log?.attributes['exception.message']).toBe('broken')
  expect(log?.attributes).not.toHaveProperty('exception.stacktrace')
})

test('a failed boot step is one ERROR log record with its type and stack', async () => {
  recording = recordingTelemetry()
  const { lifecycle, exited } = setup()
  void lifecycle.boot('migration', () => Promise.reject(queryError()))
  expect(await exited).toBe(1)
  const failed = recording.logs.filter(
    (log) => log.attributes['basalt.lifecycle.event'] === 'boot.failed',
  )
  expect(failed).toHaveLength(1)
  expect(failed[0]?.severityText).toBe('ERROR')
  expect(failed[0]?.body).toBe('boot failed at "migration"')
  expect(failed[0]?.attributes['exception.type']).toBe('TypeError')
  expect(String(failed[0]?.attributes['exception.stacktrace'])).toStartWith('    at ')
  expect(JSON.stringify(recording.logs)).not.toContain('secret-param')
})

test('a SIGTERM drain records its start and, before the last steps, its steps done', async () => {
  recording = recordingTelemetry()
  const { lifecycle, emit, exited } = setup()
  const seen: unknown[] = []
  lifecycle.onDrain('telemetry', () => seen.push(...events(recording!)), { last: true })
  lifecycle.onDrain('database', () => {})
  emit('SIGTERM')
  expect(await exited).toBe(0)
  expect(seen).toEqual(['drain.start', 'drain.steps_done'])
  expect(events(recording)).toEqual(['drain.start', 'drain.steps_done'])
  expect(recording.logs.map((log) => [log.severityText, log.body])).toEqual([
    ['INFO', 'SIGTERM: draining'],
    ['INFO', 'drain: steps done'],
  ])
})

test('a drain with no last step records its steps done at the end', async () => {
  recording = recordingTelemetry()
  const { emit, exited } = setup()
  emit('SIGINT')
  await exited
  expect(events(recording)).toEqual(['drain.start', 'drain.steps_done'])
})

test('a failed step is a drain.step.failed record with the step name', async () => {
  recording = recordingTelemetry()
  const { lifecycle, emit, exited } = setup()
  lifecycle.onDrain('listener', () => {
    throw new Error('boom')
  })
  emit('SIGTERM')
  expect(await exited).toBe(1)
  const failed = recording.logs.filter(
    (log) => log.attributes['basalt.lifecycle.event'] === 'drain.step.failed',
  )
  expect(failed).toHaveLength(1)
  expect(failed[0]?.severityText).toBe('ERROR')
  expect(failed[0]?.body).toBe('drain: step "listener" failed')
  expect(failed[0]?.attributes['basalt.lifecycle.step']).toBe('listener')
  expect(failed[0]?.attributes['exception.message']).toBe('boom')
})

test('a slow step is a WARN record and a step past the deadline a drain.stuck record', async () => {
  recording = recordingTelemetry()
  const { lifecycle, emit, advance, timer, exits } = setup({ slowStepMs: 100 })
  lifecycle.onDrain('jobs', async () => {
    advance(150)
  })
  lifecycle.onDrain('listener', () => new Promise(() => {}))
  emit('SIGTERM')
  await settle()
  timer.fire?.()
  expect(exits).toEqual([1])
  const [slow, stuck] = recording.logs.filter(
    (log) => log.attributes['basalt.lifecycle.step'] !== undefined,
  )
  expect([slow?.attributes, slow?.severityText]).toEqual([
    { 'basalt.lifecycle.event': 'drain.step.slow', 'basalt.lifecycle.step': 'jobs' },
    'WARN',
  ])
  expect([stuck?.attributes, stuck?.severityText]).toEqual([
    { 'basalt.lifecycle.event': 'drain.stuck', 'basalt.lifecycle.step': 'listener' },
    'ERROR',
  ])
})

test('with dropLogErrorMessages no lifecycle record carries an error message', async () => {
  recording = recordingTelemetry({ logRecordProcessors: [dropLogErrorMessages] })
  const { lifecycle, emit, exited } = setup()
  lifecycle.onDrain('listener', () => {
    throw new Error('secret-step')
  })
  void lifecycle.boot('migration', () => {
    throw new Error('secret-boot')
  })
  emit('uncaughtException', new Error('secret-crash'))
  await exited

  expect(recording.logs.map((log) => log.body)).toEqual(
    expect.arrayContaining([
      'boot failed at "migration"',
      'uncaughtException',
      'drain: step "listener" failed',
    ]),
  )
  expect(JSON.stringify(recording.logs)).not.toContain('secret')
})

test('a log record processor that throws changes neither the drain nor the exit', async () => {
  recording = recordingTelemetry({
    logRecordProcessors: [
      {
        onEmit() {
          throw new Error('processor')
        },
        forceFlush: () => Promise.resolve(),
        shutdown: () => Promise.resolve(),
      },
    ],
  })
  const { lifecycle, emit, errors, exited } = setup()
  const ran: string[] = []
  lifecycle.onDrain('database', () => ran.push('database'))
  emit('uncaughtException', new Error('broken'))
  expect(await exited).toBe(1)
  expect(ran).toEqual(['database'])
  expect(errors).toEqual(['uncaughtException: broken'])
  expect(recording.logs).toEqual([])
})
