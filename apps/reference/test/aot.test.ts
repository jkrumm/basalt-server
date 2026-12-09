/**
 * Elysia 2's AOT build evaluates the entry module to capture the routes (its dry run). The services are a layer that
 * nothing builds at import, so the dry run opens no database connection: not the pool, not the job queue's.
 */
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SEALED_NOTICE =
  '[elysia-aot]: 1 sealed validator slot carries a coercion/codec schema; 422 error details will be coarse (best-effort). Set ELYSIA_AOT_VERBOSE=1 for per-route detail.'
const APP = fileURLToPath(new URL('../', import.meta.url))
const BUILD = fileURLToPath(new URL('support/aot-build.ts', import.meta.url))
const ENTRY = fileURLToPath(new URL('support/aot-entry.ts', import.meta.url))

test('the AOT dry run of the app opens no connection to the database', async () => {
  let connections = 0
  const postgres = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        connections++
        socket.end()
      },
      data() {},
    },
  })
  const out = await mkdtemp(join(tmpdir(), 'reference-aot-'))
  try {
    const child = Bun.spawn([process.execPath, BUILD, ENTRY, out], {
      cwd: APP,
      env: { AOT_DATABASE_URL: `postgres://app@127.0.0.1:${postgres.port}/app` },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ code, stderr, built: JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') }).toEqual({
      code: 0,
      // The one route with a body parser of its own (`optionalJson`): its 422 detail is coarser, which is all it says.
      stderr: `${SEALED_NOTICE}\n`,
      built: { success: true, logs: [] },
    })
    expect(connections).toBe(0)
  } finally {
    postgres.stop(true)
    await rm(out, { recursive: true, force: true })
  }
}, 60_000)
