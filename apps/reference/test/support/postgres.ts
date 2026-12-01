/**
 * A private PostgreSQL cluster for one test file. Source: free-planning-poker,
 * `packages/test-kit/src/postgres.ts` (and `port.ts`); the `/usr/lib/postgresql` lookup for hosts that keep
 * the binaries off PATH and the pinned locale come from software-factory, `tests/support/pg.ts`.
 * A copy for the reference app only: the shared launcher is a package's job.
 */
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export type PostgresCluster = {
  /** superuser, no password, TCP on 127.0.0.1 only */
  readonly url: string
  stop(): Promise<void>
}

/** Attempts at a free port: another process can take it between the probe and the server's bind. */
const START_ATTEMPTS = 5

/** Without a locale (a launchd-started host) macOS Postgres turns multithreaded at start and dies. */
const PG_ENV = { ...process.env, LC_ALL: 'C' }

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (address === null || typeof address === 'string') throw new Error('the OS gave no TCP address')
  return address.port
}

/** `PG_BIN_DIR`, else the `initdb` on PATH, else the newest `/usr/lib/postgresql/<major>/bin`. */
async function binDir(): Promise<string> {
  const given = process.env['PG_BIN_DIR']
  if (given) return given
  const initdb = Bun.which('initdb')
  if (initdb) return dirname(initdb)
  const majors = await readdir('/usr/lib/postgresql').catch(() => [] as string[])
  const [newest] = majors.toSorted((a, b) => Number(b) - Number(a))
  if (newest === undefined) {
    throw new Error('no PostgreSQL server binaries: put initdb on PATH or set PG_BIN_DIR')
  }
  return join('/usr/lib/postgresql', newest, 'bin')
}

async function run(command: string[]): Promise<{ ok: boolean; output: string }> {
  const child = Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe', env: PG_ENV })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { ok: code === 0, output: `${stdout}${stderr}`.trim() }
}

export async function startPostgres(): Promise<PostgresCluster> {
  const bin = await binDir()
  const dir = await mkdtemp(join(tmpdir(), 'reference-pg-'))
  const data = join(dir, 'data')
  const log = join(dir, 'postgres.log')
  const stop = async () => {
    await run([join(bin, 'pg_ctl'), '-D', data, '-m', 'immediate', '-w', 'stop'])
    await rm(dir, { recursive: true, force: true })
  }
  try {
    const init = await run([
      join(bin, 'initdb'),
      '-D',
      data,
      '--username=postgres',
      '--auth=trust',
      '--encoding=UTF8',
      '--locale=C',
      '--no-sync',
    ])
    if (!init.ok) throw new Error(`initdb failed: ${init.output}`)
    for (let attempt = 1; ; attempt++) {
      const port = await freePort()
      // Durability is off: a test cluster is thrown away.
      const settings = `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c fsync=off -c synchronous_commit=off -c full_page_writes=off`
      const started = await run([
        join(bin, 'pg_ctl'),
        `--pgdata=${data}`,
        `--log=${log}`,
        `--options=${settings}`,
        '--wait',
        '--timeout=60',
        'start',
      ])
      if (started.ok) return { url: `postgres://postgres@127.0.0.1:${port}/postgres`, stop }
      const text = await readFile(log, 'utf8').catch(() => '')
      if (!/could not bind|address already in use/i.test(text) || attempt === START_ATTEMPTS) {
        throw new Error(`postgres did not start: ${started.output}\n${text}`)
      }
    }
  } catch (error) {
    await stop()
    throw error
  }
}
