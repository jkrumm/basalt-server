/** The defaults against a real process: Bun delivers the events, and the module ends it. */
import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

const MODULE = fileURLToPath(new URL('../../src/lifecycle/index.ts', import.meta.url))
const TELEMETRY = fileURLToPath(new URL('../../src/telemetry/index.ts', import.meta.url))

async function run(act: string) {
  const script = `
    import { createLifecycle } from ${JSON.stringify(MODULE)}
    const lifecycle = createLifecycle({ version: 'abc' })
    lifecycle.onDrain('database', async () => console.log('database closed'))
    setInterval(() => {}, 1000)
    ${act}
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
  return { stdout, stderr, code }
}

test.each([
  ['a signal', "process.kill(process.pid, 'SIGTERM')", 0, ''],
  [
    'an uncaught exception',
    "setTimeout(() => { throw new Error('broken') })",
    1,
    'uncaughtException: broken\n',
  ],
  [
    'an unhandled rejection',
    "void Promise.reject(new Error('broken'))",
    1,
    'unhandledRejection: broken\n',
  ],
])('%s drains the process', async (_name, act, exit, errors) => {
  const { stdout, stderr, code } = await run(act)
  expect([code, stderr]).toEqual([exit, errors])
  expect(stdout).toContain('database closed')
})

test('an idle server with a linger accepts and answers 503 after SIGTERM, then exits 0', async () => {
  const script = `
    import { createLifecycle, drainListener } from ${JSON.stringify(MODULE)}
    const lifecycle = createLifecycle({ version: 'abc', lingerMs: 1000 })
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => lifecycle.health.response() })
    lifecycle.onDrain('listener', () => drainListener(server))
    console.log(server.url.href)
  `
  const child = Bun.spawn([process.execPath, '-e', script], { env: {}, stdout: 'pipe' })
  const reader = child.stdout.getReader()
  const url = new TextDecoder().decode((await reader.read()).value).trim()
  const signalled = performance.now()
  child.kill('SIGTERM')
  // The line the drain starts with: the signal has arrived, and health has turned.
  await reader.read()
  await Bun.sleep(500)
  const response = await fetch(url, { headers: { connection: 'close' } })
  expect(response.status).toBe(503)
  expect(await child.exited).toBe(0)
  expect(performance.now() - signalled).toBeGreaterThanOrEqual(1000)
})

test('a step that never ends still delivers drain.stuck, and the process ends within a second more', async () => {
  const bodies: string[] = []
  await using collector = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    // Protobuf carries its strings as they are, so the names can be read from the bytes.
    async fetch(request) {
      if (new URL(request.url).pathname === '/v1/logs') bodies.push(await request.text())
      return new Response()
    },
  })
  const script = `
    import { createLifecycle } from ${JSON.stringify(MODULE)}
    import { startTelemetry } from ${JSON.stringify(TELEMETRY)}
    const lifecycle = createLifecycle({ version: 'abc', deadlineMs: 200 })
    const telemetry = startTelemetry({
      serviceName: 'example-server',
      namespace: 'example',
      appEnv: 'dev',
      hostName: 'example-host',
      endpoint: ${JSON.stringify(collector.url.href)},
    })
    lifecycle.onDrain('telemetry', () => telemetry.shutdown(), { last: true })
    lifecycle.onDrain('listener', () => new Promise(() => {}))
    const began = performance.now()
    process.on('exit', () => console.log('took ' + Math.round(performance.now() - began)))
    process.kill(process.pid, 'SIGTERM')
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
  expect([code, stderr]).toEqual([1, 'drain: stuck in step "listener" after 200 ms\n'])
  const sent = bodies.join()
  expect(sent).toContain('drain.stuck')
  expect(sent).not.toContain('drain.steps_done')
  const took = Number(/took (\d+)/.exec(stdout)?.[1])
  expect(took).toBeGreaterThanOrEqual(200)
  // The bound itself is 1200 ms; the rest is timer slack on a loaded host.
  expect(took).toBeLessThan(1500)
})
