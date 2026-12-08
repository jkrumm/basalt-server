/**
 * A private PostgreSQL cluster and what starts, stops and sweeps one. Node APIs only, no `bun` import:
 * `node.ts` bundles this file for a Node process (`basalt-server/test/node`), so after a change here run
 * `make node-kit`. A cluster lives under `/tmp`, listens on a free loopback port with trust
 * authentication and is removed when the run ends. Nothing here connects to a server it did not start,
 * and nothing skips: what is missing throws.
 */
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { accessSync, constants, existsSync, rmSync } from 'node:fs'
import { lstat, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { freePort } from './port.ts'

export type TestCluster = {
  /** the superuser's URL of the database `postgres` */
  readonly url: string
  /** the cluster's directory */
  readonly dir: string
  /** stops the server and removes the directory */
  stop(): Promise<void>
  /** `stop` without awaiting, for `process.on('exit', …)`, where nothing asynchronous runs */
  stopSync(): void
  /** stops the server and keeps its directory and data, for a test of an outage; `resume` starts it again */
  halt(): Promise<void>
  /** starts a halted server again on the same port, with its data; throws if it does not start */
  resume(): Promise<void>
}

/** `/tmp`, not `TMPDIR`: a later run must find what this one left, whatever its environment says. */
export const ROOT = '/tmp'
export const PREFIX = 'basalt-pg-'
export const SUPERUSER = 'postgres'
/** Attempts at a port: another process can take it between the probe and the server's bind. */
const START_ATTEMPTS = 5
/** Durability is off: a test cluster is thrown away. */
const SETTINGS = [
  'listen_addresses=127.0.0.1',
  "unix_socket_directories=''",
  'fsync=off',
  'synchronous_commit=off',
  'full_page_writes=off',
]

/** The `code` of a system error, as `EEXIST`. */
export const codeOf = (error: unknown) =>
  error instanceof Error && 'code' in error ? error.code : undefined

/** Without a locale (a launchd-started host) macOS Postgres turns multithreaded at start and dies. */
const pgEnv = () => ({ ...process.env, LC_ALL: 'C' })

/** The process whose end ends the run: under `bun test --parallel` the runner of the workers. */
export const ownerPid = () => (process.env['BUN_TEST_WORKER_ID'] ? process.ppid : process.pid)

export async function run(command: string[]): Promise<{ ok: boolean; output: string }> {
  const [file = '', ...args] = command
  const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], env: pgEnv() })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
  const [code] = await once(child, 'close')
  return { ok: code === 0, output: `${stdout}${stderr}`.trim() }
}

/** The file's text, '' when it cannot be read. */
export async function readText(path: string): Promise<string> {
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

/** The first directory of PATH that holds an executable of this name. */
function dirOnPath(name: string): string | undefined {
  return (process.env['PATH'] ?? '').split(delimiter).find((dir) => {
    try {
      accessSync(join(dir, name), constants.X_OK)
      return dir !== ''
    } catch {
      return false
    }
  })
}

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
  const onPath = dirOnPath('initdb')
  const found = [
    ...(onPath ? [onPath] : []),
    ...(await versionedBins('/opt/homebrew/opt', /^postgresql(@\d+)?$/)),
    ...(await versionedBins('/usr/local/opt', /^postgresql(@\d+)?$/)),
    ...(await versionedBins('/usr/lib/postgresql', /^\d+$/)),
  ].find(holdsServer)
  if (found) return found
  throw new Error(
    'no PostgreSQL server binaries: set PG_BIN_DIR to the directory that holds initdb and pg_ctl',
  )
}

const stopArgs = (dir: string) => ['-D', join(dir, 'data'), '-m', 'immediate', '-w', 'stop']

export const stopServer = (bin: string, dir: string) => run([join(bin, 'pg_ctl'), ...stopArgs(dir)])

async function removeCluster(bin: string, dir: string): Promise<void> {
  await stopServer(bin, dir)
  await rm(dir, { recursive: true, force: true })
}

/**
 * A shell that outlives the run: once `owner` is gone, however it ended, it stops the server under
 * `dir` and removes the directory. Forked twice, because the test runner kills what still descends
 * from it, and in a session of its own, because a time limit kills a whole process group.
 */
export async function watch(bin: string, owner: number, dir: string): Promise<void> {
  const script = `while kill -0 "$1" 2>/dev/null && [ -d "$3" ]; do sleep 0.2; done
"$2" -D "$3/data" -m immediate -w stop >/dev/null 2>&1
rm -rf "$3"`
  const fork = 'sh -c "$0" watch "$@" </dev/null >/dev/null 2>&1 &'
  const args = [script, String(owner), join(bin, 'pg_ctl'), dir]
  const shell = spawn('/bin/sh', ['-c', fork, ...args], {
    env: pgEnv(),
    stdio: 'ignore',
    detached: true,
  })
  await once(shell, 'exit')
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
export async function ours(path: string): Promise<boolean> {
  const found = await lstat(path)
  return found.isDirectory() && found.uid === process.getuid?.()
}

/**
 * Removes the clusters whose owning process is gone, which their shell did not (a reboot, a kill that
 * took both). A leaked server holds a shared memory segment, and macOS has only 32.
 */
export async function sweep(bin: string): Promise<void> {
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
    stopSync: () => {
      spawnSync(join(bin, 'pg_ctl'), stopArgs(dir), { stdio: 'ignore', env: pgEnv() })
      rmSync(dir, { recursive: true, force: true })
    },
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
export async function initAndStart(launch: Launch): Promise<number> {
  const { bin, dir, settings = [], pickPort = freePort } = launch
  const flags = ['--auth=trust', '--encoding=UTF8', '--locale=C', '--no-sync']
  const init = await run([join(bin, 'initdb'), '-D', join(dir, 'data'), '-U', SUPERUSER, ...flags])
  if (!init.ok) throw new Error(`initdb failed: ${init.output}`)
  return startServer(bin, dir, [...SETTINGS, ...settings], pickPort)
}

export const urlOf = (port: number, role: string, database: string) =>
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
