import { expect, test } from 'bun:test'
import { healthRoutes } from '../../src/elysia/index.ts'
import { createHealth } from '../../src/lifecycle/index.ts'

test('GET /health answers the report: 200 while serving, 503 while draining', async () => {
  const health = createHealth('v1')
  const app = healthRoutes(health)
  const ask = async () => {
    const response = await app.handle(new Request('http://localhost/health'))
    return { status: response.status, body: await response.json() }
  }
  health.setReason('queue', 'queue_stalled')
  expect(await ask()).toEqual({
    status: 200,
    body: { status: 'degraded', version: 'v1', reasons: ['queue_stalled'] },
  })
  health.drain()
  expect(await ask()).toEqual({
    status: 503,
    body: { status: 'draining', version: 'v1', reasons: ['queue_stalled'] },
  })
})
