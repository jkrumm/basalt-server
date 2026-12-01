/** The defaults against a real process: Bun delivers the events, and the module ends it. */
import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

const MODULE = fileURLToPath(new URL('../../src/lifecycle/index.ts', import.meta.url))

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
