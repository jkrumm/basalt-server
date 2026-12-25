import { expect, test } from 'bun:test'
import { createServer, get } from 'node:http'
import { createLifecycle, drainListener } from '../../src/lifecycle/index.ts'
import { recordingTelemetry } from '../../src/test-kit/telemetry.ts'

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
  const done = drainListener(server, 10, 1000).then(() => (ended = true))
  await Bun.sleep(50)
  expect([server.stops, ended]).toEqual([[[false, 1]], false])
  server.pendingRequests = 0
  await done
  expect(server.stops).toEqual([[false, 1]])
})

test('a late force-close rejection does not escape after the bound', async () => {
  const stops: boolean[] = []
  await drainListener(
    {
      pendingRequests: 1,
      stop(force = false) {
        stops.push(force)
        return force ? Promise.reject(new Error('already closed')) : new Promise(() => {})
      },
    },
    0,
    10,
  )
  expect(stops).toEqual([false, true])
})

test('a request that never ends is forced closed before later drain steps run', async () => {
  const entered = Promise.withResolvers<void>()
  const server = Bun.serve({
    port: 0,
    hostname: 'localhost',
    fetch() {
      entered.resolve()
      return new Promise<Response>(() => {})
    },
  })
  const recording = recordingTelemetry()
  const request = fetch(server.url).catch(() => undefined)
  const lifecycle = createLifecycle({
    version: undefined,
    process: { on() {} },
    exit() {},
    console: { log() {}, error() {} },
  })
  let flushed = false
  lifecycle.onDrain('listener', () => drainListener(server, 0, 30))
  lifecycle.onDrain('telemetry', () => (flushed = true))
  try {
    await entered.promise
    await lifecycle.stop('test')
    expect(flushed).toBe(true)
    expect(await request).toBeUndefined()
    const forced = recording.logs.filter(
      (log) => log.attributes['basalt.lifecycle.event'] === 'drain.listener.forced',
    )
    expect(forced.map((log) => [log.severityText, log.body, log.attributes])).toEqual([
      [
        'WARN',
        'drain: listener closed by force, pending requests: 1, sockets: 0',
        {
          'basalt.lifecycle.event': 'drain.listener.forced',
          'basalt.lifecycle.pending_requests': 1,
          'basalt.lifecycle.pending_sockets': 0,
        },
      ],
    ])
  } finally {
    recording.stop()
    void server.stop(true)
  }
})

test.each([true, false])('node:http drains an active response (finishes: %s)', async (finishes) => {
  const entered = Promise.withResolvers<() => void>()
  const recording = recordingTelemetry()
  const server = createServer((_, response) => entered.resolve(() => response.end('done')))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no HTTP port')
  try {
    const result = Promise.withResolvers<string | undefined>()
    const request = get({ host: '127.0.0.1', port: address.port, agent: false }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => (body += chunk))
      response.on('end', () => result.resolve(body))
    })
    request.on('error', () => result.resolve(undefined))
    const finish = await entered.promise
    const drained = drainListener(server, 0, finishes ? 1000 : 30)
    if (finishes) finish()
    await drained
    try {
      expect(recording.logs.map((log) => log.body)).toEqual(
        finishes ? [] : ['drain: listener closed by force, open connections: 1'],
      )
      expect(server.listening).toBe(false)
      if (finishes) expect(await result.promise).toBe('done')
    } finally {
      request.destroy()
    }
  } finally {
    recording.stop()
    server.closeAllConnections()
    server.close()
  }
})
