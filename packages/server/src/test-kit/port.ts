import { once } from 'node:events'
import { createServer } from 'node:net'

// Below the ports an OS hands to `listen(0)` and to outgoing connections (Linux from 32768, macOS
// from 49152): between this call and the caller's own listen, none of those can take the port.
const FIRST = 10_000
const END = 32_768

// From a random start and then in order: one process never gets the same port twice in a row, and two
// processes seldom walk the same stretch.
let cursor = Math.floor(Math.random() * (END - FIRST))
const following = () => FIRST + (cursor++ % (END - FIRST))

async function bindable(port: number): Promise<boolean> {
  const server = createServer()
  try {
    server.listen(port, '127.0.0.1')
    // Rejects on the `error` event; Bun may also throw from listen itself.
    await once(server, 'listening')
  } catch {
    return false
  }
  server.close()
  await once(server, 'close')
  return true
}

/** The first of up to 100 candidates that can be bound. */
export async function firstFree(candidate: () => number): Promise<number> {
  for (let tries = 0; tries < 100; tries++) {
    const port = candidate()
    if (await bindable(port)) return port
  }
  throw new Error('no free TCP port on 127.0.0.1 in 100 tries')
}

/** A TCP port on 127.0.0.1 that was free at the moment of the call: bound and closed again. */
export function freePort(): Promise<number> {
  return firstFree(following)
}
