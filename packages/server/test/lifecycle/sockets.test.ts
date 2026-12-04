import { expect, test } from 'bun:test'
import {
  DRAIN_CLOSE_CODE,
  drainListener,
  drainSockets,
  type DrainableSocket,
} from '../../src/lifecycle/index.ts'

function fakeSocket(sockets: Set<DrainableSocket>, closes: boolean) {
  const calls: [number | undefined, string | undefined][] = []
  const socket: DrainableSocket = {
    close(code, reason) {
      calls.push([code, reason])
      if (closes) sockets.delete(socket)
    },
  }
  sockets.add(socket)
  return { socket, calls }
}

test('closes each socket with 4002 and resolves once the set is empty', async () => {
  const sockets = new Set<DrainableSocket>()
  const a = fakeSocket(sockets, true)
  const b = fakeSocket(sockets, true)
  expect(await drainSockets(sockets)).toBe(0)
  expect(a.calls).toEqual([[DRAIN_CLOSE_CODE, 'server draining']])
  expect(b.calls).toEqual([[4002, 'server draining']])
})

test('an empty set resolves at once and closes nothing', async () => {
  expect(await drainSockets(new Set())).toBe(0)
})

test('gives up after the bound and says how many are left', async () => {
  const sockets = new Set<DrainableSocket>()
  fakeSocket(sockets, false)
  const began = performance.now()
  expect(await drainSockets(sockets, { boundMs: 60, code: 4100 })).toBe(1)
  expect(performance.now() - began).toBeLessThan(1000)
})

test('a socket whose close throws does not stop the others', async () => {
  const sockets = new Set<DrainableSocket>()
  const bad: DrainableSocket = {
    close() {
      throw new Error('already closing')
    },
  }
  sockets.add(bad)
  const good = fakeSocket(sockets, true)
  expect(await drainSockets(sockets, { boundMs: 60 })).toBe(1)
  expect(good.calls).toHaveLength(1)
})

test('drains a real server with one open socket inside the deadline', async () => {
  const sockets = new Set<DrainableSocket>()
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request, srv) {
      if (srv.upgrade(request)) return undefined
      return new Response('ok')
    },
    websocket: {
      open: (ws) => void sockets.add(ws),
      close: (ws) => void sockets.delete(ws),
      message() {},
    },
  })
  const client = new WebSocket(`ws://127.0.0.1:${server.port}`)
  const closed = new Promise<number>((resolve) =>
    client.addEventListener('close', (event) => resolve(event.code)),
  )
  await new Promise((resolve) => client.addEventListener('open', resolve))
  expect(sockets.size).toBe(1)

  const began = performance.now()
  expect(await drainSockets(sockets)).toBe(0)
  await drainListener(server)
  expect(performance.now() - began).toBeLessThan(2000)
  expect(await closed).toBe(4002)
  expect(sockets.size).toBe(0)
})
