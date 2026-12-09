/** The address a libpq client reads from its environment. Plain TypeScript: it imports nothing, so a core folder may. */

/**
 * libpq fills the host, port and user a URL leaves out from `PGHOST`, `PGPORT` and `PGUSER`; `@effect/sql-pg` reads
 * none of them. So the URL carries them as parameters: `postgres:///app` with `PGHOST=/tmp` logs in over the socket in
 * `/tmp`, as it did with postgres.js. A value the URL names wins. The process's entry file reads the three variables
 * and passes them in.
 */
export function withLibpqDefaults(
  url: string,
  defaults: { readonly host?: string; readonly port?: number; readonly user?: string },
): string {
  const parsed = new URL(url)
  const fill = (name: string, value: string | number | undefined, named: boolean) => {
    if (value === undefined || named || parsed.searchParams.has(name)) return
    parsed.searchParams.set(name, String(value))
  }
  fill('host', defaults.host, parsed.hostname !== '')
  fill('port', defaults.port, parsed.port !== '')
  fill('user', defaults.user, parsed.username !== '')
  return parsed.toString()
}
