/**
 * Private PostgreSQL clusters for tests: one for a whole run with a database per call
 * (`startTestDatabase`), or one of the caller's own (`startTestCluster`, in `cluster.ts`). The
 * database half needs Bun.
 */
import { SQL } from 'bun'
import { createHash, randomBytes } from 'node:crypto'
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

/**
 * What a run prepares once and each file of it copies. A copy has the objects, rows, database settings and roles
 * of `prepare`, but not its `ALTER DEFAULT PRIVILEGES` or grants on the database itself.
 */
export type TestTemplate = {
  /** names the prepared database within the run: files that pass the same key copy the same one */
  readonly key: string
  /**
   * fills the empty database at this URL as its owner (the migrations); it closes its connections before it
   * resolves, or no copy can be made
   */
  prepare(url: string): Promise<unknown>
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

/** Drops the database if there is one, then the roles its owner created and left (roles are cluster-wide), then it. */
async function dropDatabase(sql: SQL, name: string): Promise<void> {
  await sql.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  const made: { name: string }[] = await sql`
    SELECT r.rolname AS name FROM pg_auth_members m
    JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles c ON c.oid = m.member
    WHERE c.rolname = ${name} AND m.admin_option`
  for (const role of made) await sql.unsafe(`DROP ROLE "${role.name}"`)
  await sql.unsafe(`DROP ROLE IF EXISTS ${name}`)
}

/** Creates the role and its database, a copy of the database `from` when one is named. */
async function createDatabase(sql: SQL, name: string, from?: string): Promise<void> {
  await sql.unsafe(`CREATE ROLE ${name} LOGIN CREATEROLE`)
  const copy = from ? `TEMPLATE ${from} STRATEGY FILE_COPY` : ''
  // Closed until PUBLIC has lost CONNECT: another file's role may try in between.
  await sql.unsafe(`CREATE DATABASE ${name} OWNER ${name} ${copy} ALLOW_CONNECTIONS false`)
  await sql.unsafe(`REVOKE CONNECT ON DATABASE ${name} FROM PUBLIC`)
  await sql.unsafe(`ALTER DATABASE ${name} ALLOW_CONNECTIONS true`)
}

/**
 * The name of the run's prepared database of this key. The first caller prepares it while the others wait on
 * a lock. A failure is written beside the cluster, so no later caller prepares again. `datistemplate` is set
 * last: what a killed preparer left is not one, and is made anew.
 */
async function templateOf(port: number, dir: string, template: TestTemplate): Promise<string> {
  const name = `template_${createHash('sha256').update(template.key).digest('hex').slice(0, 16)}`
  const failed = join(dir, `${name}.failed`)
  await asSuperuser(port, async (sql) => {
    // Held until this connection closes.
    await sql`SELECT pg_advisory_lock(hashtext(${name}))`
    const failure = await readText(failed)
    if (failure) throw new Error(failure)
    const ready = await sql`SELECT 1 FROM pg_database WHERE datname = ${name} AND datistemplate`
    if (ready.length > 0) return
    await dropDatabase(sql, name)
    await createDatabase(sql, name)
    try {
      await template.prepare(urlOf(port, name, name))
      // Not its role's own: `REASSIGN OWNED` in a copy would move the template too.
      await sql.unsafe(`ALTER DATABASE ${name} OWNER TO ${SUPERUSER}`)
      await sql.unsafe(`ALTER DATABASE ${name} IS_TEMPLATE true`)
    } catch (error) {
      const message = `the test template "${template.key}" was not prepared: ${String(error)}`
      await writeFile(failed, message)
      await dropDatabase(sql, name)
      throw new Error(message, { cause: error })
    }
  })
  return name
}

/**
 * Copies the template, as file clones where the server can (18 and newer), and gives the copy what the
 * template's role had: its objects, the database's settings and, as a member of it, its roles and grants.
 */
async function copyTemplate(port: number, name: string, template: string): Promise<void> {
  await asSuperuser(port, async (sql) => {
    const clones = await sql`
      SELECT 1 FROM pg_settings WHERE name = 'file_copy_method' AND 'clone' = ANY (enumvals)`
    if (clones.length > 0) await sql`SET file_copy_method = 'clone'`
    await createDatabase(sql, name, template)
    await sql.unsafe(`GRANT ${template} TO ${name}`)
    // What `ALTER DATABASE … SET` wrote is not part of a copy.
    await sql`
      INSERT INTO pg_db_role_setting (setdatabase, setrole, setconfig)
      SELECT made.oid,
        CASE WHEN s.setrole = to_regrole(${template}) THEN to_regrole(${name})::oid ELSE s.setrole END,
        s.setconfig
      FROM pg_db_role_setting s
      JOIN pg_database t ON t.oid = s.setdatabase AND t.datname = ${template}
      JOIN pg_database made ON made.datname = ${name}`
  })
  const own = new SQL(urlOf(port, SUPERUSER, name), { max: 1 })
  try {
    await own.unsafe(`REASSIGN OWNED BY ${template} TO ${name}`)
  } finally {
    await own.close()
  }
}

/**
 * A new database on the run's cluster, which the first call of a run starts: call it once per test file.
 * Without a `template` it is empty. With one it is a copy of what the run prepared once under that key,
 * which costs a fraction of the migrations; a `prepare` that failed fails every call of the key.
 */
export async function startTestDatabase(
  options: { template?: TestTemplate } = {},
): Promise<TestDatabase> {
  const { dir, port } = await runCluster(await findBinDir())
  const name = `test_${randomBytes(8).toString('hex')}`
  if (options.template) {
    await copyTemplate(port, name, await templateOf(port, dir, options.template))
  } else {
    await asSuperuser(port, (sql) => createDatabase(sql, name))
  }
  return {
    url: urlOf(port, name, name),
    dir,
    stop: () => asSuperuser(port, (sql) => dropDatabase(sql, name)),
  }
}
