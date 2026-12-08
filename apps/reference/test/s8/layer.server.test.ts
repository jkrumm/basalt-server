/** The runtime's layer against a real process: release order, a failing acquisition, a signal mid-build. */
import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

const MODULE = fileURLToPath(new URL('../../src/s8/lifecycle.ts', import.meta.url))
const EFFECT = import.meta.resolve('effect', import.meta.url)

/** The shape of `src/s8/index.ts`: one resource, then a second whose acquisition is `second`. */
async function run(second: string, act = '', deadlineMs = 20_000) {
  const script = `
    import { makeLifecycle } from ${JSON.stringify(MODULE)}
    import { Context, Effect, Layer, ManagedRuntime } from ${JSON.stringify(EFFECT)}
    const lifecycle = makeLifecycle({ version: 'abc', deadlineMs: ${deadlineMs} })
    const say = (line) => Effect.sync(() => console.log(line))
    class Port extends Context.Service()('port') {}
    setInterval(() => {}, 1000)
    // Slow, as a real telemetry flush is.
    lifecycle.onDrain('telemetry', Effect.sleep(50).pipe(Effect.andThen(say('telemetry'))), { last: true })
    const program = Effect.gen(function* () {
      const live = Layer.effect(Port, Effect.gen(function* () {
        yield* Effect.addFinalizer(() => lifecycle.step('database', say('database')))
        yield* lifecycle.boot('compose', ${second})
        lifecycle.onDrain('listener', say('listener'))
        return {}
      }))
      yield* lifecycle.runtime(ManagedRuntime.make(live))
      console.log('up')
      ${act}
    })
    await Effect.runPromise(program)
  `
  const child = Bun.spawn([process.execPath, '-e', script], {
    env: {},
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { lines: stdout.trimEnd().split('\n'), stderr, code }
}

const signal = "yield* Effect.sync(() => process.kill(process.pid, 'SIGTERM'))"

test('steps, then what the layer acquired, then the last steps', async () => {
  const { lines, code } = await run('Effect.void', signal)
  expect(code).toBe(0)
  expect(lines).toEqual([
    'up',
    'SIGTERM: draining',
    'listener',
    'database',
    'telemetry',
    expect.any(String),
  ])
})

test('a failing acquisition releases what was acquired and exits 1', async () => {
  const { lines, stderr, code } = await run("Effect.fail(new Error('no database'))")
  expect([code, stderr]).toEqual([1, 'boot failed at "compose": no database\n'])
  expect(lines).toEqual(['boot failure: draining', 'database', 'telemetry', expect.any(String)])
})

test('a signal while the layer is building', async () => {
  const hung =
    "Effect.suspend(() => { setTimeout(() => process.kill(process.pid, 'SIGTERM'), 20); return Effect.never })"
  const { lines, stderr, code } = await run(hung)
  expect([code, stderr]).toEqual([0, ''])
  expect(lines).toEqual(['SIGTERM: draining', 'database', 'telemetry', expect.any(String)])
})
