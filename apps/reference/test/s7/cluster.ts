/**
 * Spike S7: a private cluster with the role the mini row creates: one role (`basalt_reference`, connection
 * limit 10), one database it may only connect to, one schema it owns. No CREATE on the database.
 */
import postgres from 'postgres'
import { startPostgres, type PostgresCluster } from '../support/postgres.ts'

export const ROLE = 'basalt_reference'
export const DATABASE = 'basalt_reference'
export const SCHEMA = 'reference'

export type S7Cluster = {
  readonly cluster: PostgresCluster
  /** superuser, never counted against the role */
  readonly adminUrl: string
  readonly roleUrl: string
  readonly admin: ReturnType<typeof postgres>
  stop(): Promise<void>
}

export async function startS7Cluster(
  options: { limit?: number; createOnDatabase?: boolean } = {},
): Promise<S7Cluster> {
  const cluster = await startPostgres()
  const base = new URL(cluster.url)
  const adminUrl = new URL(cluster.url)
  adminUrl.pathname = '/' + DATABASE
  const roleUrl = new URL(adminUrl)
  roleUrl.username = ROLE
  const root = postgres(cluster.url, { max: 1 })
  await root.unsafe(`CREATE ROLE ${ROLE} LOGIN CONNECTION LIMIT ${options.limit ?? 10}`)
  await root.unsafe(`CREATE DATABASE ${DATABASE}`)
  await root.unsafe(`REVOKE ALL ON DATABASE ${DATABASE} FROM PUBLIC`)
  await root.unsafe(`GRANT CONNECT ON DATABASE ${DATABASE} TO ${ROLE}`)
  if (options.createOnDatabase ?? true) {
    await root.unsafe(`GRANT CREATE ON DATABASE ${DATABASE} TO ${ROLE}`)
  }
  await root.end()
  const admin = postgres(adminUrl.toString(), { max: 2 })
  await admin.unsafe(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`)
  await admin.unsafe(`CREATE SCHEMA ${SCHEMA} AUTHORIZATION ${ROLE}`)
  void base
  return {
    cluster,
    adminUrl: adminUrl.toString(),
    roleUrl: roleUrl.toString(),
    admin,
    stop: async () => {
      await admin.end()
      await cluster.stop()
    },
  }
}

/** Sessions of the role, by application_name, polled until `stop`; the peak per name and in total. */
export function watchSessions(admin: ReturnType<typeof postgres>, everyMs = 50) {
  const peak = new Map<string, number>()
  let peakTotal = 0
  let busy = false
  const timer = setInterval(async () => {
    if (busy) return
    busy = true
    try {
      const rows =
        await admin`select application_name as app, count(*)::int as n from pg_stat_activity where usename = ${ROLE} group by 1`
      let total = 0
      for (const row of rows) {
        total += row['n'] as number
        peak.set(
          row['app'] as string,
          Math.max(peak.get(row['app'] as string) ?? 0, row['n'] as number),
        )
      }
      peakTotal = Math.max(peakTotal, total)
    } finally {
      busy = false
    }
  }, everyMs)
  return {
    reset() {
      peak.clear()
      peakTotal = 0
    },
    stop() {
      clearInterval(timer)
      return { total: peakTotal, byApp: Object.fromEntries([...peak].toSorted()) }
    },
    snapshot: () => ({ total: peakTotal, byApp: Object.fromEntries([...peak].toSorted()) }),
  }
}
