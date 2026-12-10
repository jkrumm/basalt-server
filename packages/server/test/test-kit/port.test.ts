import { expect, test } from 'bun:test'

import { freePort } from '../../src/test-kit/index.ts'
import { firstFree } from '../../src/test-kit/port.ts'

test('two ports in a row can both be listened on', async () => {
  const ports = [await freePort(), await freePort()]
  const servers = ports.map((port) =>
    Bun.serve({ port, hostname: '127.0.0.1', fetch: () => new Response('ok') }),
  )
  try {
    expect(servers.map((server) => server.port)).toEqual(ports)
  } finally {
    await Promise.all(servers.map((server) => server.stop(true)))
  }
})

// A port above these can go to another process's `listen(0)` before the caller listens on it, and a
// smoke test then asks that process for its health.
test('a port stays below the ones the OS hands to listen(0)', async () => {
  const port = await freePort()
  expect(port).toBeGreaterThanOrEqual(10_000)
  expect(port).toBeLessThan(32_768)
})

test('a taken port is passed over, and no free one at all throws', async () => {
  const holder = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
  const free = await freePort()
  const candidates = [Number(holder.port), free]
  try {
    expect(await firstFree(() => candidates.shift() ?? 0)).toBe(free)
    await expect(firstFree(() => Number(holder.port))).rejects.toThrow('no free TCP port')
  } finally {
    await holder.stop(true)
  }
})
