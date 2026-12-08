import { SQL } from 'bun'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { findBinDir, launchCluster, newestFirst } from '../../src/test-kit/cluster.ts'
import { runDir } from '../../src/test-kit/postgres.ts'
import { freePort, startTestCluster, startTestDatabase, until } from '../../src/test-kit/index.ts'

const KIT = join(import.meta.dir, '../../src/test-kit/index.ts')
const TIMEOUT_MS = 90_000

let scratch: string

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'test-kit-'))
})

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true })
})

/** One client per query, closed again, so nothing is left to a stopped server. */
async function query(url: string, statement: string): Promise<Record<string, unknown>[]> {
  const sql = new SQL(url, { max: 1 })
  try {
    return await sql.unsafe(statement)
  } finally {
    await sql.close()
  }
}

const reachable = (url: string) =>
  query(url, 'SELECT 1').then(
    () => true,
    () => false,
  )

/** A Bun process of its own, as another run would be: no variable of this runner reaches it. */
function bun(args: string[], env: Record<string, string> = {}) {
  const { PATH = '', PG_BIN_DIR } = process.env
  return Bun.spawn([process.execPath, ...args], {
    cwd: scratch,
    env: { PATH, ...(PG_BIN_DIR ? { PG_BIN_DIR } : {}), ...env },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

async function ended(child: ReturnType<typeof bun>) {
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, output: stdout + stderr }
}

test('a missing binary directory fails with a message', async () => {
  const missing = join(scratch, 'no-binaries')
  const message = `no PostgreSQL server binaries: ${missing} has no initdb and pg_ctl`
  expect(await startTestCluster({ binDir: missing }).catch(String)).toBe(`Error: ${message}`)
  expect(await findBinDir(undefined, { PG_BIN_DIR: missing }).catch(String)).toContain(message)
  expect(existsSync(join(await findBinDir(undefined, {}), 'initdb'))).toBe(true)
})

test(
  'a missing binary directory turns a test run red, it does not skip',
  async () => {
    await writeFile(
      join(scratch, 'missing.test.ts'),
      `import { beforeAll, test } from 'bun:test'
import { startTestDatabase } from ${JSON.stringify(KIT)}
beforeAll(async () => void (await startTestDatabase()))
test('needs the database', () => {})
`,
    )
    const run = await ended(bun(['test', './missing.test.ts'], { PG_BIN_DIR: '/nonexistent' }))
    expect(run.output).toContain('no PostgreSQL server binaries: /nonexistent')
    expect(run.output).not.toContain('skip')
    expect(run.code).not.toBe(0)
  },
  TIMEOUT_MS,
)

test(
  'a server that cannot be initialised fails every database of the run with its reason',
  async () => {
    const bin = join(scratch, 'broken-bin')
    await Bun.write(join(bin, 'initdb'), '#!/bin/sh\necho broken initdb >&2\nexit 1\n')
    await Bun.write(join(bin, 'pg_ctl'), '#!/bin/sh\nexit 1\n')
    await chmod(join(bin, 'initdb'), 0o755)
    await chmod(join(bin, 'pg_ctl'), 0o755)
    expect(await startTestCluster({ binDir: bin }).catch(String)).toBe(
      'Error: initdb failed: broken initdb',
    )
    await writeFile(
      join(scratch, 'broken.ts'),
      `import { startTestDatabase } from ${JSON.stringify(KIT)}
for (const attempt of [1, 2]) {
  await startTestDatabase().then(
    () => console.log(attempt, 'started'),
    (error) => console.log(attempt, String(error)),
  )
}
`,
    )
    const { output } = await ended(bun(['broken.ts'], { PG_BIN_DIR: bin }))
    expect(output).toContain('1 Error: initdb failed: broken initdb')
    expect(output).toContain("2 Error: the run's test cluster did not start")
  },
  TIMEOUT_MS,
)

// One cluster for both: each one costs an `initdb`.
test(
  'a cluster passes a taken port, takes a database and a query, and stop removes its directory',
  async () => {
    const holder = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
    const ports = [Number(holder.port), await freePort()]
    const asked: number[] = []
    try {
      const cluster = await launchCluster({
        pickPort: async () => {
          const port = ports[asked.length] ?? 0
          asked.push(port)
          return port
        },
      })
      try {
        expect(asked).toEqual(ports)
        expect(new URL(cluster.url).port).toBe(String(ports[1]))
        expect(existsSync(join(cluster.dir, 'data'))).toBe(true)
        await query(cluster.url, 'CREATE DATABASE example')
        const url = cluster.url.replace(/postgres$/, 'example')
        expect(await query(url, 'SELECT current_database() AS name')).toEqual([{ name: 'example' }])
      } finally {
        await cluster.stop()
      }
      expect(existsSync(cluster.dir)).toBe(false)
      expect(await reachable(cluster.url)).toBe(false)
    } finally {
      await holder.stop(true)
    }
  },
  TIMEOUT_MS,
)

test(
  'a cluster halts, refuses connections, and resumes on its port with its data',
  async () => {
    const cluster = await startTestCluster()
    try {
      await query(cluster.url, 'CREATE TABLE kept (id int)')
      await query(cluster.url, 'INSERT INTO kept VALUES (7)')
      await cluster.halt()
      expect(existsSync(cluster.dir)).toBe(true)
      const port = Number(new URL(cluster.url).port)
      const refused = await Bun.connect({
        hostname: '127.0.0.1',
        port,
        socket: { data() {} },
      }).then(
        () => 'connected',
        (error: { code?: string }) => error.code,
      )
      expect(refused).toBe('ECONNREFUSED')
      await cluster.resume()
      expect(await query(cluster.url, 'SELECT id FROM kept')).toEqual([{ id: 7 }])
    } finally {
      await cluster.stop()
    }
    expect(existsSync(cluster.dir)).toBe(false)
  },
  TIMEOUT_MS,
)

test(
  'stopSync stops the server and removes its directory before it returns',
  async () => {
    const cluster = await startTestCluster()

    cluster.stopSync()

    expect(existsSync(cluster.dir)).toBe(false)
    expect(await reachable(cluster.url)).toBe(false)
  },
  TIMEOUT_MS,
)

test(
  'resume throws when another process took the port while the cluster was halted',
  async () => {
    const cluster = await startTestCluster()
    const port = Number(new URL(cluster.url).port)
    try {
      await cluster.halt()
      const holder = Bun.serve({ port, hostname: '127.0.0.1', fetch: () => new Response() })
      try {
        expect(await cluster.resume().catch(String)).toContain('postgres did not start again')
      } finally {
        await holder.stop(true)
      }
    } finally {
      await cluster.stop()
    }
  },
  TIMEOUT_MS,
)

test(
  'the next start sweeps a cluster whose owner is gone, and no other',
  async () => {
    // The owner lives while the cluster starts, so that no other run's sweep takes it before this one.
    const owner = Bun.spawn(['sleep', '120'])
    // The run's own cluster has a living owner.
    const kept = await startTestDatabase()
    // Without its watching shell, as after a kill that took run and shell.
    const left = await launchCluster({ owner: owner.pid, watched: false })
    try {
      expect(await reachable(left.url)).toBe(true)
      owner.kill('SIGKILL')
      await owner.exited
      const next = await startTestCluster()
      await next.stop()
      expect(existsSync(left.dir)).toBe(false)
      expect(await reachable(left.url)).toBe(false)
      expect(await reachable(kept.url)).toBe(true)
    } finally {
      owner.kill('SIGKILL')
      await left.stop()
      await kept.stop()
    }
  },
  TIMEOUT_MS,
)

test(
  'databases of one cluster do not see each other',
  async () => {
    const [first, second] = [await startTestDatabase(), await startTestDatabase()]
    expect(first.dir).toBe(second.dir)
    const names = [first, second].map(({ url }) => new URL(url).pathname.slice(1))
    expect(names[0]).not.toBe(names[1])

    await query(first.url, 'CREATE TABLE mine (id int)')
    expect(await query(second.url, "SELECT to_regclass('mine') AS found")).toEqual([
      { found: null },
    ])
    const crossed = new URL(first.url)
    crossed.pathname = `/${names[1]}`
    expect(await query(crossed.href, 'SELECT 1').catch(String)).toContain(
      'permission denied for database',
    )

    // A role a file creates goes with its database.
    const role = `${names[0]}_reader`
    await query(first.url, `CREATE ROLE ${role}`)
    await query(first.url, `SET ROLE ${role}`)
    await first.stop()
    expect(await reachable(first.url)).toBe(false)
    expect(
      await query(second.url, `SELECT rolname FROM pg_roles WHERE rolname LIKE '${names[0]}%'`),
    ).toEqual([])
    await second.stop()
  },
  TIMEOUT_MS,
)

// A host with one version installed never compares two, so the order has its own test.
test('of several installed versions the newest is taken first', () => {
  expect(newestFirst(['postgresql@9', 'postgresql', 'postgresql@18'])).toEqual([
    'postgresql@18',
    'postgresql@9',
    'postgresql',
  ])
  expect(newestFirst(['15', '16'])).toEqual(['16', '15'])
})

// The name is the process's own, so a leftover of a dead run with the same pid is another directory.
test('the directory of a run is named by its owner and the start of that process', async () => {
  const mine = await runDir(process.pid)
  expect(mine).toMatch(new RegExp(`/tmp/basalt-pg-${process.pid}-run-\\w+\\d{4}$`))
  expect(await runDir(process.pid)).toBe(mine)
})

test(
  "a directory of a run that is not this user's own is refused",
  async () => {
    await writeFile(
      join(scratch, 'planted.ts'),
      `import { startTestDatabase } from ${JSON.stringify(KIT)}
await Bun.stdin.text()
await startTestDatabase().then(
  () => console.log('joined'),
  (error) => console.log(String(error)),
)
`,
    )
    const child = bun(['planted.ts'])
    // A link at the run's path: what another user of /tmp could put there.
    const planted = await runDir(child.pid)
    await symlink(scratch, planted)
    try {
      void child.stdin.end()
      expect((await ended(child)).output).toContain("is not this user's directory")
    } finally {
      await rm(planted, { force: true })
    }
  },
  TIMEOUT_MS,
)

/** A test file that keeps one table, which a second file on the same database could not create. */
const fixture = (out: string) => `import { SQL } from 'bun'
import { expect, test } from 'bun:test'
import { startTestDatabase, until } from ${JSON.stringify(KIT)}

test('has a database of its own', async () => {
  const database = await startTestDatabase()
  const sql = new SQL(database.url, { max: 1 })
  await sql\`CREATE TABLE mine (id int)\`
  const tables = await sql\`SELECT tablename FROM pg_tables WHERE schemaname = 'public'\`
  expect(tables.map((row) => row.tablename)).toEqual(['mine'])
  await Bun.write(${JSON.stringify(out)}, database.url + ' ' + database.dir)
  await sql.close()
}, 60_000)
`

test(
  'two test files of a run in parallel workers share its cluster, each with its own database',
  async () => {
    const files = ['a', 'b'].map((name) => ({
      test: `./two-files-${name}.test.ts`,
      out: join(scratch, `two-files-${name}.out`),
    }))
    for (const file of files) await writeFile(join(scratch, file.test), fixture(file.out))
    const run = await ended(bun(['test', '--parallel=2', ...files.map((file) => file.test)]))
    expect(run.code, run.output).toBe(0)

    const [a = [], b = []] = await Promise.all(
      files.map(async (file) => (await Bun.file(file.out).text()).split(' ')),
    )
    const [url, dir = ''] = a
    expect(b[1]).toBe(dir)
    expect(b[0]).not.toBe(url)
    // Removed once the run is over, although no file stopped anything.
    await until(() => !existsSync(dir), 'the cluster of the run to be removed', 20_000)
  },
  TIMEOUT_MS,
)

test(
  'a killed run leaves no cluster behind',
  async () => {
    await writeFile(
      join(scratch, 'killed.ts'),
      `import { startTestDatabase } from ${JSON.stringify(KIT)}
const database = await startTestDatabase()
console.log(database.url + ' ' + database.dir)
setInterval(() => {}, 1000)
`,
    )
    const child = bun(['killed.ts'])
    let seen = ''
    for await (const chunk of child.stdout) {
      seen += new TextDecoder().decode(chunk)
      if (seen.includes('\n')) break
    }
    const [url = '', dir = ''] = seen.trim().split(' ')
    expect(await reachable(url)).toBe(true)
    child.kill('SIGKILL')
    await child.exited
    await until(() => !existsSync(dir), 'the killed run to be cleaned up', 20_000)
    expect(await reachable(url)).toBe(false)
  },
  TIMEOUT_MS,
)
