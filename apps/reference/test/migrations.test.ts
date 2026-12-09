/**
 * The drift test: a schema change without a migration fails here. Source: free-planning-poker,
 * `apps/api/src/db/migrations.test.ts`.
 */
import { expect, test } from 'bun:test'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getTableConfig } from 'drizzle-orm/pg-core'
import config from '../drizzle.config.ts'
import { notes } from '../src/services/schema.ts'

const APP = fileURLToPath(new URL('../', import.meta.url))
const DRIZZLE_KIT = join(APP, 'node_modules/.bin/drizzle-kit')

// Generates into a copy of the migrations folder, so a drift fails here and leaves the checkout alone.
test('schema.ts and the migrations have no drift', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reference-drift-'))
  try {
    await cp(join(APP, 'drizzle'), join(dir, 'out'), { recursive: true })
    await writeFile(
      join(dir, 'drizzle.config.ts'),
      // The app's own settings, pointed at the copy. drizzle-kit 1.0 loads no JSON config.
      `export default ${JSON.stringify({ ...config, schema: join(APP, 'src/services/schema.ts'), out: 'out' })}\n`,
    )
    const child = Bun.spawn([DRIZZLE_KIT, 'generate', '--config', 'drizzle.config.ts'], {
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

test('the list reads the notes through their index on created_at', () => {
  const [index] = getTableConfig(notes).indexes
  expect(index?.config.name).toBe('notes_created_at_idx')
  expect(
    index?.config.columns.map((column) => ('name' in column ? column.name : undefined)),
  ).toEqual(['created_at'])
})
