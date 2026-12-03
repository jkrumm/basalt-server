/**
 * Private PostgreSQL clusters for tests: one for a whole run with a database per call
 * (`startTestDatabase`), or one of the caller's own (`startTestCluster`). A cluster lives under `/tmp`,
 * listens on a free loopback port with trust authentication and is removed when the run ends. Nothing
 * here connects to a server it did not start, and nothing skips: what is missing throws.
 */
import { SQL } from 'bun'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { freePort } from './port.ts'
import { until } from './until.ts'

export type TestCluster = {
  /** the superuser's URL of the database `postgres` */
  readonly url: string
  /** the cluster's directory */
  readonly dir: string
  /** stops the server and removes the directory */
  stop(): Promise<void>
  /** stops the server and keeps its directory and data, for a test of an outage; `resume` starts it again */
  halt(): Promise<void>
  /** starts a halted server again on the same port, with its data; throws if it does not start */
  resume(): Promise<void>
}

export type TestDatabase = {
  /** the URL of this database as its owner, a role that is no superuser but may create roles */
  readonly url: string
  /** the directory of the run's cluster, which holds it */
  readonly dir: string
  /** drops the database and its roles; the cluster stays until the run ends */
  stop(): Promise<void>
}

/** `/tmp`, not `TMPDIR`: a later run must find what this one left, whatever its environment says. */
const ROOT = '/tmp'
const PREFIX = 'basalt-pg-'
const SUPERUSER = 'postgres'
/** Attempts at a port: another process can take it between the probe and the server's bind. */
const START_ATTEMPTS = 5
/** How long a worker waits for the one that starts the run's cluster. */
const START_WAIT_MS = 120_000
/** Durability is off: a test cluster is thrown away. */
const SETTINGS = [
  'listen_addresses=127.0.0.1',
  "unix_socket_directories=''",
  'fsync=off',
  'synchronous_commit=off',
  'full_page_writes=off',
]
/** For the shared cluster: every file's pools, and `SET ROLE` to a role a file created. */
const SHARED_SETTINGS = ['max_connections=400', 'createrole_self_grant=set,inherit']

/** The `code` of a system error, as `EEXIST`. */
const codeOf = (error: unknown) =>
  error instanceof Error && 'code' in error ? error.code : undefined

/** Without a locale (a launchd-started host) macOS Postgres turns multithreaded at start and dies. */
const pgEnv = () => ({ ...process.env, LC_ALL: 'C' })

/** The process whose end ends the run: under `bun test --parallel` the runner of the workers. */
const ownerPid = () => (process.env['BUN_TEST_WORKER_ID'] ? process.ppid : process.pid)

async function run(command: string[]): Promise<{ ok: boolean; output: string }> {
  const child = Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe', env: pgEnv() })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { ok: code === 0, output: `${stdout}${stderr}`.trim() }
}

/** The file's text, '' when it cannot be read. */
async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return ''
  }
}

/** The names in a directory, none when it cannot be read. */
async function entries(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch {
    return []
  }
}

const versionOf = (entry: string) => Number(entry.replace(/\D/g, ''))

/** Version directories as `18` or `postgresql@18`, the newest first; one without a number is last. */
export const newestFirst = (names: string[]) =>
  // A copy, then `sort`: `toSorted` is ES2023, and a server's tsc reads this source under its own `lib`.
  // oxlint-disable-next-line unicorn/no-array-sort
  [...names].sort((a, b) => versionOf(b) - versionOf(a))

/** `<parent>/<version>/bin` of every installed version, the newest first. */
async function versionedBins(parent: string, name: RegExp): Promise<string[]> {
  const names = (await entries(parent)).filter((entry) => name.test(entry))
  return newestFirst(names).map((entry) => join(parent, entry, 'bin'))
}

const holdsServer = (dir: string) =>
  existsSync(join(dir, 'initdb')) && existsSync(join(dir, 'pg_ctl'))

/**
 * The directory of `initdb` and `pg_ctl`: `binDir` or `PG_BIN_DIR` when one names it, else the
 * `initdb` on PATH, Homebrew's, or Debian's and Ubuntu's. A named directory has no fallback.
 */
export async function findBinDir(
  binDir?: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const named = binDir ?? env['PG_BIN_DIR']
  if (named) {
    if (holdsServer(named)) return named
    throw new Error(`no PostgreSQL server binaries: ${named} has no initdb and pg_ctl`)
  }
  const onPath = Bun.which('initdb')
  const found = [
    ...(onPath ? [dirname(onPath)] : []),
    ...(await versionedBins('/opt/homebrew/opt', /^postgresql(@\d+)?$/)),
    ...(await versionedBins('/usr/local/opt', /^postgresql(@\d+)?$/)),
    ...(await versionedBins('/usr/lib/postgresql', /^\d+$/)),
  ].find(holdsServer)
  if (found) return found
  throw new Error(
    'no PostgreSQL server binaries: set PG_BIN_DIR to the directory that holds initdb and pg_ctl',
  )
}

const stopServer = (bin: string, dir: string) =>
  run([join(bin, 'pg_ctl'), '-D', join(dir, 'data'), '-m', 'immediate', '-w', 'stop'])

async function removeCluster(bin: string, dir: string): Promise<void> {
  await stopServer(bin, dir)
  await rm(dir, { recursive: true, force: true })
}

/**
 * A shell that outlives the run: once `owner` is gone, however it ended, it stops the server under
 * `dir` and removes the directory. Forked twice, because the test runner kills what still descends
 * from it, and in a session of its own, because a time limit kills a whole process group.
 */
async function watch(bin: string, owner: number, dir: string): Promise<void> {
  const script = `while kill -0 "$1" 2>/dev/null && [ -d "$3" ]; do sleep 0.2; done
"$2" -D "$3/data" -m immediate -w stop >/dev/null 2>&1
rm -rf "$3"`
  const fork = 'sh -c "$0" watch "$@" </dev/null >/dev/null 2>&1 &'
  const args = [script, String(owner), join(bin, 'pg_ctl'), dir]
  await Bun.spawn(['/bin/sh', '-c', fork, ...args], {
    env: pgEnv(),
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: true,
  }).exited
}

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch (error) {
    // Another user's process: it runs, and it is not ours to clean up after.
    return codeOf(error) === 'EPERM'
  }
}

/** Whether the pid in `postmaster.pid` is still a server on this directory: `pg_ctl` trusts the file. */
async function serves(data: string): Promise<boolean> {
  const [pid] = (await readText(join(data, 'postmaster.pid'))).split('\n')
  if (!pid) return false
  return (await run(['ps', '-ww', '-o', 'command=', '-p', pid])).output.includes(data)
}

/** Whether the path is a directory of this user: `/tmp` is everybody's, and a link is not one. */
async function ours(path: string): Promise<boolean> {
  const found = await lstat(path)
  return found.isDirectory() && found.uid === process.getuid?.()
}

/**
 * Removes the clusters whose owning process is gone, which their shell did not (a reboot, a kill that
 * took both). A leaked server holds a shared memory segment, and macOS has only 32.
 */
async function sweep(bin: string): Promise<void> {
  for (const name of await entries(ROOT)) {
    const owner = new RegExp(`^${PREFIX}(\\d+)-`).exec(name)?.[1]
    if (!owner || alive(Number(owner))) continue
    const dir = join(ROOT, name)
    try {
      if (!(await ours(dir))) continue
      if (await serves(join(dir, 'data'))) await stopServer(bin, dir)
      await rm(dir, { recursive: true, force: true })
    } catch {
      // Another run's sweep was first.
    }
  }
}

/** The options of `pg_ctl start`: the port, then the settings. */
const serverOptions = (port: number, settings: string[]) =>
  [`-p ${port}`, ...settings.map((setting) => `-c ${setting}`)].join(' ')

/** Starts the server on a free port; only a taken port is tried again. */
async function startServer(
  bin: string,
  dir: string,
  settings: string[],
  pickPort: () => Promise<number>,
): Promise<number> {
  const log = join(dir, 'postgres.log')
  for (let attempt = 1; ; attempt++) {
    const port = await pickPort()
    const data = ['-D', join(dir, 'data'), '-l', log]
    const start = ['-o', serverOptions(port, settings), '-w', '-t', '60', 'start']
    const started = await run([join(bin, 'pg_ctl'), ...data, ...start])
    if (started.ok) return port
    // A `start` that timed out leaves its server running.
    await stopServer(bin, dir)
    const text = await readText(log)
    if (!/could not bind|address already in use/i.test(text) || attempt === START_ATTEMPTS) {
      throw new Error(`postgres did not start: ${started.output}\n${text}`)
    }
    // The next attempt is judged by its own log.
    await rm(log, { force: true })
  }
}

/** The handle of a started cluster: `halt` and `resume` keep its directory, its data and its port. */
function clusterOf(bin: string, dir: string, port: number, settings: string[]): TestCluster {
  const data = join(dir, 'data')
  return {
    url: urlOf(port, SUPERUSER, SUPERUSER),
    dir,
    stop: () => removeCluster(bin, dir),
    halt: async () => {
      const halted = await run([join(bin, 'pg_ctl'), '-D', data, '-m', 'fast', '-w', 'stop'])
      if (!halted.ok) throw new Error(`postgres did not stop: ${halted.output}`)
    },
    resume: async () => {
      const started = await run([
        join(bin, 'pg_ctl'),
        '-D',
        data,
        '-l',
        join(dir, 'postgres.log'),
        '-o',
        serverOptions(port, settings),
        '-w',
        '-t',
        '60',
        'start',
      ])
      if (!started.ok) throw new Error(`postgres did not start again: ${started.output}`)
    },
  }
}

type Launch = {
  bin: string
  dir: string
  settings?: string[]
  pickPort?: () => Promise<number>
}

/** Initialises a cluster in `dir` and starts it; returns the port. */
async function initAndStart(launch: Launch): Promise<number> {
  const { bin, dir, settings = [], pickPort = freePort } = launch
  const flags = ['--auth=trust', '--encoding=UTF8', '--locale=C', '--no-sync']
  const init = await run([join(bin, 'initdb'), '-D', join(dir, 'data'), '-U', SUPERUSER, ...flags])
  if (!init.ok) throw new Error(`initdb failed: ${init.output}`)
  return startServer(bin, dir, [...SETTINGS, ...settings], pickPort)
}

const urlOf = (port: number, role: string, database: string) =>
  `postgres://${role}@127.0.0.1:${port}/${database}`

/**
 * `startTestCluster` with the seams the kit's own tests need: another owner, no watching shell (a
 * leftover for the sweep), a chosen port.
 */
export async function launchCluster(
  options: {
    binDir?: string | undefined
    owner?: number
    watched?: boolean
    pickPort?: () => Promise<number>
  } = {},
): Promise<TestCluster> {
  const { binDir, owner = ownerPid(), watched = true, pickPort = freePort } = options
  const bin = await findBinDir(binDir)
  await sweep(bin)
  const dir = await mkdtemp(join(ROOT, `${PREFIX}${owner}-`))
  try {
    // Before the start, so that a run killed during it leaves nothing either.
    if (watched) await watch(bin, owner, dir)
    const port = await initAndStart({ bin, dir, pickPort })
    return clusterOf(bin, dir, port, SETTINGS)
  } catch (error) {
    await removeCluster(bin, dir)
    throw error
  }
}

/**
 * A cluster of the caller's own, for a test that needs what a database cannot keep apart: transaction
 * ids and snapshots, server settings, roles by a fixed name, a restart.
 */
export function startTestCluster(options: { binDir?: string } = {}): Promise<TestCluster> {
  return launchCluster({ binDir: options.binDir })
}

async function asSuperuser<T>(port: number, work: (sql: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(urlOf(port, SUPERUSER, SUPERUSER), { max: 1 })
  try {
    return await work(sql)
  } finally {
    await sql.close()
  }
}

/** Waits for the starter of the run's cluster: `state` holds its port, or why there is none. */
async function joinCluster(dir: string): Promise<number> {
  const state = join(dir, 'state')
  const text = await until(() => readText(state), `the test cluster in ${dir}`, START_WAIT_MS)
  const port = Number(text)
  if (!port) throw new Error(`the run's test cluster did not start: ${text}`)
  return port
}

/**
 * The directory of the cluster of the run that `owner` is: named by the process's start time too, so
 * that a later process with the same pid does not join what a dead run left.
 */
export async function runDir(owner: number): Promise<string> {
  const started = (await run(['ps', '-o', 'lstart=', '-p', String(owner)])).output
  return join(ROOT, `${PREFIX}${owner}-run-${started.replace(/\W/g, '')}`)
}

/** The run's one cluster: whoever makes its directory starts it, the other workers and files join. */
async function runCluster(bin: string): Promise<{ dir: string; port: number }> {
  const owner = ownerPid()
  const dir = await runDir(owner)
  const state = join(dir, 'state')
  const publish = async (text: string) => {
    await writeFile(`${state}.tmp`, text)
    await rename(`${state}.tmp`, state)
  }
  try {
    await mkdir(dir, { mode: 0o700 })
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') throw error
    if (!(await ours(dir))) throw new Error(`${dir} is not this user's directory`, { cause: error })
    return { dir, port: await joinCluster(dir) }
  }
  try {
    await watch(bin, owner, dir)
    await sweep(bin)
    const port = await initAndStart({ bin, dir, settings: SHARED_SETTINGS })
    // A file's role reaches its own database only.
    await asSuperuser(port, async (sql) => {
      await sql.unsafe('REVOKE CONNECT ON DATABASE postgres FROM PUBLIC')
      await sql.unsafe('REVOKE CONNECT ON DATABASE template1 FROM PUBLIC')
    })
    await publish(String(port))
    return { dir, port }
  } catch (error) {
    await publish(String(error))
    await stopServer(bin, dir)
    throw error
  }
}

/** Drops the database, then the roles its owner created and left (roles are cluster-wide), then it. */
async function dropDatabase(sql: SQL, name: string): Promise<void> {
  await sql.unsafe(`DROP DATABASE ${name} WITH (FORCE)`)
  const made: { name: string }[] = await sql`
    SELECT r.rolname AS name FROM pg_auth_members m
    JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles c ON c.oid = m.member
    WHERE c.rolname = ${name} AND m.admin_option`
  for (const role of made) await sql.unsafe(`DROP ROLE "${role.name}"`)
  await sql.unsafe(`DROP ROLE ${name}`)
}

/**
 * A new, empty database on the run's cluster, which the first call of a run starts: call it once per
 * test file and migrate it there.
 */
export async function startTestDatabase(): Promise<TestDatabase> {
  const { dir, port } = await runCluster(await findBinDir())
  const name = `test_${randomBytes(8).toString('hex')}`
  await asSuperuser(port, async (sql) => {
    await sql.unsafe(`CREATE ROLE ${name} LOGIN CREATEROLE`)
    // Closed until PUBLIC has lost CONNECT: another file's role may try in between.
    await sql.unsafe(`CREATE DATABASE ${name} OWNER ${name} ALLOW_CONNECTIONS false`)
    await sql.unsafe(`REVOKE CONNECT ON DATABASE ${name} FROM PUBLIC`)
    await sql.unsafe(`ALTER DATABASE ${name} ALLOW_CONNECTIONS true`)
  })
  return {
    url: urlOf(port, name, name),
    dir,
    stop: () => asSuperuser(port, (sql) => dropDatabase(sql, name)),
  }
}
