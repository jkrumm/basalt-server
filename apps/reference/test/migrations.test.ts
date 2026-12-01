/**
 * The drift test: a schema change without a migration fails here. Source: free-planning-poker,
 * `apps/api/src/db/migrations.test.ts`.
 */
import { expect, test } from 'bun:test'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const APP = fileURLToPath(new URL('../', import.meta.url))
const DRIZZLE_KIT = join(APP, 'node_modules/.bin/drizzle-kit')

// Generates into a copy of the migrations folder, so a drift fails here and leaves the checkout alone.
test('schema.ts and the migrations have no drift', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reference-drift-'))
  try {
    await cp(join(APP, 'drizzle'), join(dir, 'out'), { recursive: true })
    await writeFile(
      join(dir, 'drizzle.config.json'),
      JSON.stringify({
        dialect: 'postgresql',
        schema: join(APP, 'src/db/schema.ts'),
        out: 'out',
        schemaFilter: ['reference'],
        migrations: { schema: 'reference', table: '__drizzle_migrations' },
      }),
    )
    const child = Bun.spawn([DRIZZLE_KIT, 'generate', '--config', 'drizzle.config.json'], {
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(stdout + stderr).toContain('No schema changes')
    expect(code).toBe(0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)
