/** The process shape: the real entry file from boot to exit, over a socket. */
import { DRAIN_DEADLINE_MS } from 'basalt-server/lifecycle'
import {
  freePort,
  runServerProcess,
  startServerProcess,
  type ServerProcess,
} from 'basalt-server/test'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

const ENTRY = fileURLToPath(new URL('../src/main.ts', import.meta.url))
const TOKEN = 'a'.repeat(32)

let upstream: ReturnType<typeof Bun.serve>
let databaseUrl: string
const servers: ServerProcess[] = []

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response(null, { status: 204 }),
  })
  // The pool connects with its first query and this server has none: nothing listens here, and nothing minds.
  databaseUrl = `postgres://postgres@127.0.0.1:${await freePort()}/postgres`
})

afterAll(async () => {
  for (const server of servers) server.kill()
  await upstream.stop(true)
})

/** Only what is listed reaches the process: no variable of the host's. */
const entry = (env: Record<string, string> = {}) => ({
  entry: ENTRY,
  env: {
    API_TOKENS: `ci:${TOKEN}`,
    GIT_SHA: 'smoke',
    DATABASE_URL: databaseUrl,
    UPSTREAM_URL: upstream.url.origin,
    ...env,
  },
})

test('boots, serves its routes and exits 0 on SIGTERM', async () => {
  const server = await startServerProcess(entry())
  servers.push(server)
  expect(server.output().stdout).toContain(`listening on ${server.base} `)

  const health = await server.health()
  expect([health.status, await health.json()]).toEqual([
    200,
    { status: 'ok', version: 'smoke', reasons: [] },
  ])
  expect((await fetch(`${server.base}/upstream`)).status).toBe(401)
  const answered = await fetch(`${server.base}/upstream`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  expect([answered.status, await answered.json()]).toEqual([200, { status: 204 }])

  const stopped = performance.now()
  const exit = await server.stop()
  expect(performance.now() - stopped).toBeLessThan(DRAIN_DEADLINE_MS)
  expect([exit.code, exit.stderr]).toEqual([0, ''])
  // The runtime's release is a drain step of its own, and the drain says it finished.
  expect(exit.stdout).toMatch(/\neffect runtime: disposed in \d+ ms\n/)
  expect(exit.stdout).toContain('drained in')
}, 60_000)

test('a wrong environment fails the env step in one line and exits non-zero', async () => {
  const { code, stderr } = await runServerProcess(entry({ API_TOKENS: 'ci:short' }))
  expect(code).not.toBe(0)
  expect(stderr.trimEnd().split('\n')).toHaveLength(1)
  expect(stderr).toStartWith('boot failed at "env": ')
}, 60_000)
