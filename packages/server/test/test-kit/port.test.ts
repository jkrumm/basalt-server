import { expect, test } from 'bun:test'

import { freePort } from '../../src/test-kit/index.ts'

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
