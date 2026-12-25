import { SQL, type Socket } from 'bun'
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as SqlClient from 'effect/sql/SqlClient'
import { databaseLayer } from '../../src/effect/db.ts'
import { Transactions } from '../../src/effect/transactions.ts'
import { startTestCluster, startTestDatabase, type TestDatabase } from '../../src/test-kit/index.ts'

setDefaultTimeout(60_000)

type Pair = { peer?: Socket<Pair>; held: Uint8Array[]; early: Uint8Array[] }

/**
 * A TCP proxy in front of the database that can stop forwarding what the client sends. The bytes are held, not
 * dropped, so a stalled network comes back as it would: the server sees them in order when `forward` runs.
 * `halt()` of the cluster closes the sockets, so it cannot show a database that stops answering without that.
 */
async function startProxy(target: { port: number }) {
  let swallowing = false
  const pairs = new Set<Socket<Pair>>()
  const send = (to: Socket<Pair> | undefined, bytes: Uint8Array, queue: Uint8Array[]) =>
    to ? void to.write(bytes) : void queue.push(bytes)
  const listener = Bun.listen<Pair>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      async open(client) {
        client.data = { held: [], early: [] }
        pairs.add(client)
        client.data.peer = await Bun.connect<Pair>({
          hostname: '127.0.0.1',
          port: target.port,
          data: { peer: client, held: [], early: [] },
          socket: {
            data: (upstream, chunk) => void upstream.data.peer?.write(new Uint8Array(chunk)),
            close: (upstream) => void upstream.data.peer?.end(),
          },
        })
        for (const bytes of client.data.early) client.data.peer.write(bytes)
      },
      data(client, chunk) {
        const bytes = new Uint8Array(chunk)
        if (swallowing) client.data.held.push(bytes)
        else send(client.data.peer, bytes, client.data.early)
      },
      close(client) {
        pairs.delete(client)
        client.data.peer?.end()
      },
    },
  })
  return {
    port: listener.port,
    swallow: () => void (swallowing = true),
    forward() {
      swallowing = false
      for (const client of pairs) {
        for (const bytes of client.data.held.splice(0))
          send(client.data.peer, bytes, client.data.early)
      }
    },
    stop: () => listener.stop(true),
  }
}

let database: TestDatabase
let direct: SQL

beforeAll(async () => {
  database = await startTestDatabase()
  direct = new SQL(database.url, { max: 2 })
  await direct`CREATE TABLE held (id int PRIMARY KEY)`
})

afterAll(async () => {
  await direct.close()
  await database.stop()
})

const DEADLINE = '1 second'
/** Longer than the deadline and every wait inside the cases: a run that has not ended by then is a hang. */
const WINDOW_MS = 5000
const wait = (ms: number) =>
  new Promise<'waited'>((resolve) => setTimeout(() => resolve('waited'), ms))

/** One statement on the pool. */
const statement = (text: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    return yield* sql.unsafe(text)
  })

type Measured = {
  /** the run ended within 2 s of its start, with the deadline at 1 s */
  endedWithin2s: boolean
  /** the error the run ended with, once the proxy forwards again */
  exit: string
  /** the next statement on the same pool, after the proxy forwards again */
  poolAfter: 'works' | 'stuck'
  /** the server held a lock of the transaction at the end of the window */
  lockHeld: boolean
  /** ms from the start until the server let the lock go, when it did within the window */
  lockGoneAt: number | undefined
}

const exitText = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? 'success' : Exit.isFailure(exit) ? String(exit.cause) : 'interrupted'

let sequence = 0
/** The write's own transaction id, taken by its INSERT, is held by the server as long as the transaction is open. */
async function holdsLock(applicationName: string): Promise<boolean> {
  const rows = await direct`
    SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE a.application_name = ${applicationName} AND l.locktype = 'transactionid' AND l.granted`
  return Number(rows[0]?.n) > 0
}

/**
 * Runs `Transactions.run(body)` under a 1 second `Effect.timeout` on a pool of one behind a proxy of its own, so
 * cases run side by side, with the proxy swallowing from
 * the point `body` arms it, and records what the deadline did, what the server still holds, and whether the pool
 * answers once the proxy forwards again.
 */
async function measure(options: {
  startupParameters?: Record<string, string>
  armBefore?: boolean
  body: (arm: Effect.Effect<void>) => Effect.Effect<void, unknown, SqlClient.SqlClient>
}): Promise<Measured> {
  const applicationName = `tx-${++sequence}`
  const id = sequence
  const url = new URL(database.url)
  const proxy = await startProxy({ port: Number(url.port) })
  url.port = String(proxy.port)
  const runtime = ManagedRuntime.make(
    databaseLayer({
      url: url.toString(),
      max: 1,
      applicationName,
      ...(options.startupParameters ? { startupParameters: options.startupParameters } : {}),
    }),
  )
  try {
    // The pool connects on its first query; the proxy swallows only after that.
    await runtime.runPromise(statement('SELECT 1'))
    const arm = Effect.sync(proxy.swallow)
    const program = Effect.gen(function* () {
      const transactions = yield* Transactions
      const sql = yield* SqlClient.SqlClient
      if (options.armBefore) yield* arm
      return yield* transactions.run(
        Effect.gen(function* () {
          yield* sql`INSERT INTO held VALUES (${id})`
          yield* options.body(arm)
        }),
      )
    }).pipe(Effect.timeout(DEADLINE))
    const started = performance.now()
    const running = runtime.runPromiseExit(program)
    let lockSeen = false
    let lockGoneAt: number | undefined
    const watching = (async () => {
      while (performance.now() - started < WINDOW_MS) {
        const held = await holdsLock(applicationName)
        if (held) lockSeen = true
        else if (lockSeen) return void (lockGoneAt = Math.round(performance.now() - started))
        await wait(50)
      }
    })()
    const first = await Promise.race([running, wait(WINDOW_MS)])
    const elapsed = performance.now() - started
    await watching
    const lockHeld = await holdsLock(applicationName)
    proxy.forward()
    const exit = await running
    const pool = await runtime.runPromiseExit(
      statement('SELECT 1').pipe(Effect.timeout('3 seconds')),
    )
    return {
      endedWithin2s: first !== 'waited' && elapsed < 2000,
      exit: exitText(exit),
      poolAfter: Exit.isSuccess(pool) ? 'works' : 'stuck',
      lockHeld,
      lockGoneAt,
    }
  } finally {
    proxy.forward()
    await runtime.dispose()
    proxy.stop()
  }
}

const doNothing = Effect.void
const failBody = (arm: Effect.Effect<void>) => Effect.andThen(arm, Effect.fail('boom'))

// Upstream Effect issue 11477: `withTransaction` runs BEGIN, COMMIT and ROLLBACK under `uninterruptibleMask` and
// restores only the acquire and the body. If Effect fixes it, these four turn red: drop the note in EFFECT.md.
const TIMED_OUT = "Cause([Fail(TimeoutError: Operation timed out after '1s')])"

test.concurrent('a deadline does not end a BEGIN that gets no answer', async () => {
  expect(await measure({ armBefore: true, body: () => doNothing })).toEqual({
    endedWithin2s: false,
    exit: TIMED_OUT,
    poolAfter: 'works',
    lockHeld: false,
    lockGoneAt: undefined,
  })
})

test.concurrent('a deadline does not end a statement of the body that gets no answer: its ROLLBACK waits as well', async () => {
  expect(await measure({ body: (arm) => Effect.andThen(arm, statement('SELECT 2')) })).toEqual({
    endedWithin2s: false,
    exit: TIMED_OUT,
    poolAfter: 'works',
    lockHeld: true,
    lockGoneAt: undefined,
  })
})

test.concurrent('a deadline does not end a COMMIT that gets no answer, and its locks stay', async () => {
  expect(await measure({ body: (arm) => arm })).toEqual({
    endedWithin2s: false,
    exit: TIMED_OUT,
    poolAfter: 'works',
    lockHeld: true,
    lockGoneAt: undefined,
  })
})

test.concurrent('a deadline does not end the ROLLBACK of a failing body that gets no answer, and its locks stay', async () => {
  expect(await measure({ body: failBody })).toEqual({
    endedWithin2s: false,
    exit: TIMED_OUT,
    poolAfter: 'works',
    lockHeld: true,
    lockGoneAt: undefined,
  })
})

test('with idle_in_transaction_session_timeout at 1 s the server lets the lock of a swallowed COMMIT go', async () => {
  const measured = await measure({
    startupParameters: { idle_in_transaction_session_timeout: '1000' },
    body: (arm) => arm,
  })
  // The server ends the session, the COMMIT fails with a lost connection, and the deadline then decides.
  expect(measured.endedWithin2s).toBe(true)
  expect(measured.lockHeld).toBe(false)
  expect(measured.lockGoneAt).toBeGreaterThan(0)
  expect(measured.lockGoneAt).toBeLessThan(3000)
  expect(measured.poolAfter).toBe('works')
})

test('a database that is gone ends the run at once, and the pool serves again when it is back', async () => {
  const cluster = await startTestCluster()
  const runtime = ManagedRuntime.make(
    databaseLayer({ url: cluster.url, max: 1, applicationName: 'tx-halt' }),
  )
  try {
    await runtime.runPromise(statement('SELECT 1'))
    const program = Effect.gen(function* () {
      const transactions = yield* Transactions
      return yield* transactions.run(
        Effect.andThen(
          Effect.promise(() => cluster.halt()),
          statement('SELECT 2'),
        ),
      )
    }).pipe(Effect.timeout(DEADLINE))
    const exit = await runtime.runPromiseExit(program)
    // halt() closes the sockets: the statement fails with a lost connection, and the deadline never decides.
    expect(Exit.isFailure(exit) && !String(exit.cause).includes('TimeoutError')).toBe(true)
    await cluster.resume()
    const pool = await runtime.runPromiseExit(
      statement('SELECT 1').pipe(Effect.timeout('5 seconds')),
    )
    expect(Exit.isSuccess(pool)).toBe(true)
  } finally {
    await runtime.dispose()
    await cluster.stop()
  }
})

const show = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const rows = yield* sql.unsafe(`SHOW ${name}`)
    return String(Object.values(rows[0] ?? {})[0])
  })

test('a pooled connection starts with idle_in_transaction_session_timeout at 1min and no statement_timeout', async () => {
  const runtime = ManagedRuntime.make(
    databaseLayer({ url: database.url, max: 1, applicationName: 'tx-defaults' }),
  )
  try {
    expect(await runtime.runPromise(show('idle_in_transaction_session_timeout'))).toBe('1min')
    expect(await runtime.runPromise(show('statement_timeout'))).toBe('0')
  } finally {
    await runtime.dispose()
  }
})

test("a value the caller passes wins over the default, and statement_timeout is the caller's own", async () => {
  const runtime = ManagedRuntime.make(
    databaseLayer({
      url: database.url,
      max: 1,
      applicationName: 'tx-caller',
      startupParameters: { idle_in_transaction_session_timeout: '5000', statement_timeout: '7000' },
    }),
  )
  try {
    expect(await runtime.runPromise(show('idle_in_transaction_session_timeout'))).toBe('5s')
    expect(await runtime.runPromise(show('statement_timeout'))).toBe('7s')
  } finally {
    await runtime.dispose()
  }
})
