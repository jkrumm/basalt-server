/**
 * Private PostgreSQL clusters for tests: one for a whole run with a database per call
 * (`startTestDatabase`), or one of the caller's own (`startTestCluster`, in `cluster.ts`). The
 * database half needs Bun.
 */
import { SQL } from 'bun'
import { randomBytes } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  codeOf,
  findBinDir,
  initAndStart,
  ours,
  ownerPid,
  PREFIX,
  readText,
  ROOT,
  run,
  stopServer,
  SUPERUSER,
  sweep,
  urlOf,
  watch,
} from './cluster.ts'
import { until } from './until.ts'

export type TestDatabase = {
  /** the URL of this database as its owner, a role that is no superuser but may create roles */
  readonly url: string
  /** the directory of the run's cluster, which holds it */
  readonly dir: string
  /** drops the database and its roles; the cluster stays until the run ends */
  stop(): Promise<void>
}

/** How long a worker waits for the one that starts the run's cluster. */
const START_WAIT_MS = 120_000
/** For the shared cluster: every file's pools, and `SET ROLE` to a role a file created. */
const SHARED_SETTINGS = ['max_connections=400', 'createrole_self_grant=set,inherit']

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
