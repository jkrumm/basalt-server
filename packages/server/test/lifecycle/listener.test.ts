import { expect, test } from 'bun:test'
import { drainListener } from '../../src/lifecycle/index.ts'

/** Records each stop with the number of requests in flight at that moment. */
function listener(pending: number) {
  const stops: [boolean, number][] = []
  return {
    stops,
    pendingRequests: pending,
    stop(closeActive = false) {
      stops.push([closeActive, this.pendingRequests])
    },
  }
}

test('stays open until the requests in flight have ended', async () => {
  const server = listener(1)
  const done = drainListener(server, 60_000)
  await Bun.sleep(30)
  expect(server.stops).toEqual([])
  server.pendingRequests = 0
  await done
  expect(server.stops).toEqual([[false, 0]])
})

test('stops accepting after the grace and still waits for the rest', async () => {
  const server = listener(1)
  let ended = false
  const done = drainListener(server, 10).then(() => (ended = true))
  await Bun.sleep(50)
  expect([server.stops, ended]).toEqual([[[false, 1]], false])
  server.pendingRequests = 0
  await done
  expect(server.stops).toEqual([[false, 1]])
})
