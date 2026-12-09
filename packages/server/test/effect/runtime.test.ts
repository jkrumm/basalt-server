import { expect, spyOn, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { bootRuntime } from '../../src/effect/index.ts'
import { createLifecycle } from '../../src/lifecycle/index.ts'

type Handlers = Map<string, (cause: unknown) => void>

/** A lifecycle on a fake process: signals and the exit are the test's. */
function setup() {
  const handlers: Handlers = new Map()
  const lines: string[] = []
  const errors: string[] = []
  const exited = Promise.withResolvers<number>()
  const lifecycle = createLifecycle({
    version: 'abc',
    process: { on: (event, listener) => handlers.set(event, listener) },
    exit: (code) => exited.resolve(code),
    timers: { after: () => () => {} },
    console: { log: (line) => lines.push(line), error: (line) => errors.push(line) },
  })
  return {
    lifecycle,
    lines,
    errors,
    exited: exited.promise,
    signal: (name: string) => handlers.get(name)?.(undefined),
  }
}

test('the runtime is built as a boot step and disposed, layer released, as a drain step', async () => {
  const { lifecycle, exited, signal } = setup()
  const released: string[] = []
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    const layer = Layer.effectDiscard(
      Effect.acquireRelease(Effect.void, () => Effect.sync(() => released.push('pool'))),
    )
    const runtime = await bootRuntime(lifecycle, layer)
    expect(await runtime.runPromise(Effect.succeed(1))).toBe(1)
    expect(released).toEqual([])
    signal('SIGTERM')
    expect(await exited).toBe(0)
    expect(released).toEqual(['pool'])
    expect(log.mock.calls.map(([line]) => String(line))).toEqual([
      expect.stringMatching(/^effect runtime: disposed in \d+ ms$/),
    ])
  } finally {
    log.mockRestore()
  }
})

test('last: true disposes the runtime after the ordinary drain steps, whatever the order of registration', async () => {
  const { lifecycle, exited, signal } = setup()
  const order: string[] = []
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    const layer = Layer.effectDiscard(
      Effect.acquireRelease(Effect.void, () => Effect.sync(() => order.push('pool closed'))),
    )
    await bootRuntime(lifecycle, layer, { last: true })
    lifecycle.onDrain('rooms', () => order.push('rooms flushed'))
    signal('SIGTERM')
    expect(await exited).toBe(0)
    expect(order).toEqual(['rooms flushed', 'pool closed'])
  } finally {
    log.mockRestore()
  }
})

test('by default the dispose is an ordinary step, at the place of the call', async () => {
  const { lifecycle, exited, signal } = setup()
  const order: string[] = []
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    const layer = Layer.effectDiscard(
      Effect.acquireRelease(Effect.void, () => Effect.sync(() => order.push('pool closed'))),
    )
    await bootRuntime(lifecycle, layer)
    lifecycle.onDrain('rooms', () => order.push('rooms flushed'))
    signal('SIGTERM')
    expect(await exited).toBe(0)
    expect(order).toEqual(['pool closed', 'rooms flushed'])
  } finally {
    log.mockRestore()
  }
})

test('a layer that fails to build is a boot failure under the step name', async () => {
  const { lifecycle, errors, exited } = setup()
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    // The boot step never settles after it fails: the process is on its way out.
    void bootRuntime(lifecycle, Layer.effectDiscard(Effect.fail('no database')), {
      name: 'services',
    })
    expect(await exited).toBe(1)
    expect(errors.some((line) => line.startsWith('boot failed at "services"'))).toBe(true)
  } finally {
    log.mockRestore()
  }
})

test('a drain that begins during the build interrupts it and is no boot failure', async () => {
  const { lifecycle, errors, exited, signal } = setup()
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    const building = Promise.withResolvers<void>()
    const layer = Layer.effectDiscard(
      Effect.sync(() => building.resolve()).pipe(Effect.andThen(Effect.never)),
    )
    void bootRuntime(lifecycle, layer)
    await building.promise
    signal('SIGTERM')
    expect(await exited).toBe(0)
    expect(errors).toEqual([])
  } finally {
    log.mockRestore()
  }
})
